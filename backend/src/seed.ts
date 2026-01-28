import 'dotenv/config';
import prisma from './config/mysql';
import driver from './config/neo4j';
import bcrypt from 'bcrypt';
import logger from './utils/logger';

const main = async () => {
    logger.info('🌱 Seeding database...');

    // 1. Create Users
    const passwordHash = await bcrypt.hash('password123', 10);

    const users = ['Alice', 'Bob', 'Charlie', 'David', 'Eve'];
    const createdUsers = [];

    for (const name of users) {
        const email = `${name.toLowerCase()}@example.com`;
        const user = await prisma.user.upsert({
            where: { email },
            update: {},
            create: { name, email, passwordHash }
        });
        createdUsers.push(user);
        logger.info(`User ${name} ready.`);
    }

    // 2. Sync Users to Neo4j
    const session = driver.session();
    try {
        for (const user of createdUsers) {
            await session.run(
                'MERGE (u:User {id: $id}) SET u.name = $name, u.email = $email',
                { id: user.id, name: user.name, email: user.email }
            );
        }
        logger.info('Synced users to Neo4j.');
    } finally {
        await session.close();
    }

    logger.info('✅ Seeding complete.');
};

main()
    .catch((e) => {
        console.error(e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
        await driver.close();
    });
