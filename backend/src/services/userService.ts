import prisma from '../config/mysql';
import bcrypt from 'bcrypt';
import driver from '../config/neo4j';
import logger from '../utils/logger';
import { logActivity } from '../utils/auditLogger';

export const registerUser = async (email: string, name: string, password: string) => {
    // 1. Hash Password
    const saltRounds = 10;
    const passwordHash = await bcrypt.hash(password, saltRounds);

    // 2. call Stored Procedure (MySQL)
    await prisma.$queryRaw`CALL sp_create_user(${email}, ${name}, ${passwordHash}, @newUserId);`;

    // 3. MySQL: Fetch the created user
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) throw new Error("User creation failed or retrieval failed");

    // 4. Leo4j Sync (Graph)
    const session = driver.session();
    try {
        await session.run(
            'MERGE (u:User {id: $id}) SET u.name = $name, u.email = $email',
            { id: user.id, name: user.name, email: user.email }
        );
        logger.info(`Synced User ${user.id} to Neo4j`);
    } catch (error) {
        logger.error(`Failed to sync User ${user.id} to Neo4j:`, error);
    } finally {
        await session.close();
    }

    // 5. MongoDB Audit
    // Log the registration event
    await logActivity('USER_REGISTERED', 'USER', user.id, user.id, { email, name });

    return user;
};

export const findUserByEmail = async (email: string) => {
    return prisma.user.findUnique({
        where: { email }
    });
};

export const findUserById = async (id: number) => {
    return prisma.user.findUnique({
        where: { id }
    });
};
