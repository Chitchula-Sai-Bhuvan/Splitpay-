import prisma from '../config/mysql';
import driver from '../config/neo4j';
import logger from '../utils/logger';
import { logActivity } from '../utils/auditLogger';

export const createGroup = async (name: string, userId: number) => {
    // 1. MySQL: Use Stored Procedure
    // sp_create_group(name, createdById, @p_groupId)
    await prisma.$queryRaw`CALL sp_create_group(${name}, ${userId}, @newGroupId);`;

    // Get the group back (we need ID). 
    // Find the latest group created by this user
    const group = await prisma.group.findFirst({
        where: { createdById: userId, name },
        orderBy: { id: 'desc' },
        include: { createdBy: true } // Fetch creator for name
    });

    if (!group) throw new Error("Group creation failed in DB");

    // 2. Neo4j: Create Group Node and Relationship
    const session = driver.session();
    try {
        await session.run(
            `
            MATCH (u:User {id: $userId})
            MERGE (g:Group {id: $groupId}) SET g.name = $name
            MERGE (u)-[:MEMBER_OF]->(g)
            `,
            { userId, groupId: group.id, name: group.name }
        );
        logger.info(`Synced Group ${group.id} to Neo4j`);
    } catch (error) {
        logger.error(`Failed to sync Group ${group.id} to Neo4j:`, error);
    } finally {
        await session.close();
    }

    // 3. MongoDB Audit
    await logActivity('GROUP_CREATED', 'GROUP', group.id, userId, {
        name: group.name,
        actorName: group.createdBy?.name || 'Unknown'
    });

    return group;
};

export const getUserGroups = async (userId: number) => {
    return prisma.group.findMany({
        where: {
            members: {
                some: { userId }
            }
        },
        include: {
            members: { include: { user: { select: { id: true, name: true, email: true } } } }
        }
    });
};

export const addMember = async (groupId: number, email: string, actorId?: number) => {
    // MySQL Procedure
    await prisma.$queryRaw`CALL sp_add_group_member(${groupId}, ${email}, 'MEMBER')`;

    // Fetch user to sync to Neo4j
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) throw new Error('User not found');

    // Add to Neo4j
    const session = driver.session();
    try {
        await session.run(
            `
            MATCH (u:User {id: $userId}), (g:Group {id: $groupId})
            MERGE (u)-[:MEMBER_OF]->(g)
            `,
            { userId: user.id, groupId }
        );
    } catch (error) {
        logger.error('Neo4j add member error:', error);
    } finally {
        await session.close();
    }

    // Fetch Actor Name for Audit
    let actorName = 'System';
    if (actorId) {
        const actor = await prisma.user.findUnique({ where: { id: actorId } });
        if (actor) actorName = actor.name || 'Unknown';
    }

    // Audit Log
    // Log as Actor if present, else System (0). Do NOT use user.id (the member being added).
    await logActivity('MEMBER_ADDED', 'GROUP', groupId, actorId || 0, {
        email,
        actorName
    });

    return user;
};
