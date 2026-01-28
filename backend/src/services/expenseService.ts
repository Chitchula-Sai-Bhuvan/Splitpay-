import prisma from '../config/mysql';
import driver from '../config/neo4j';
import logger from '../utils/logger';
import { logActivity } from '../utils/auditLogger';

interface ShareInput {
    userId: number;
    amount: number;
}

export const createExpense = async (
    groupId: number,
    payerId: number,
    description: string,
    amount: number,
    shares: ShareInput[]
) => {
    // 1. Prepare JSON for SP
    const sharesJson = JSON.stringify(shares);

    // 2. Call Stored Procedure
    // sp_add_expense(payerId, groupId, amount, description, shares_json, @expenseId)
    await prisma.$queryRaw`CALL sp_add_expense(${payerId}, ${groupId}, ${amount}, ${description}, ${sharesJson}, @newExpenseId);`;

    // 3. Fetch Expense for return and Sync
    // Find the latest expense matching criteria
    const expense = await prisma.expense.findFirst({
        where: { groupId, payerId, amount, description },
        orderBy: { id: 'desc' },
        include: {
            shares: true,
            payer: true // Fetch payer for name
        }
    });

    if (!expense) throw new Error("Expense creation failed in DB");

    // 4. Leo4j Sync (Update OWES relationships)
    const borrowers = shares.filter(s => s.userId !== payerId);

    if (borrowers.length > 0) {
        const session = driver.session();
        try {
            for (const borrower of borrowers) {
                await session.run(
                    `
                    MERGE (payer:User {id: $payerId})
                    ON CREATE SET payer.email = 'unknown' // heuristics
                    MERGE (borrower:User {id: $borrowerId})
                    ON CREATE SET borrower.email = 'unknown'
                    
                    MERGE (borrower)-[r:OWES]->(payer)
                    ON CREATE SET r.amount = $amount
                    ON MATCH SET r.amount = r.amount + $amount
                    `,
                    {
                        payerId: Number(payerId), // Ensure int
                        borrowerId: Number(borrower.userId),
                        amount: Number(borrower.amount)
                    }
                );
            }
            logger.info(`Synced Expense ${expense.id} to Neo4j graph`);
        } catch (error) {
            logger.error(`Failed to sync Expense ${expense.id} to Neo4j:`, error);
        } finally {
            await session.close();
        }
    }

    // 5. MongoDB Audit
    await logActivity('EXPENSE_ADDED', 'EXPENSE', expense.id, payerId, {
        amount,
        description,
        groupId,
        actorName: expense.payer?.name || 'Unknown'
    });

    return expense;
};

export const getGroupExpenses = async (groupId: number) => {
    return prisma.expense.findMany({
        where: { groupId },
        include: {
            payer: { select: { id: true, name: true } },
            shares: { include: { user: { select: { id: true, name: true } } } }
        },
        orderBy: { createdAt: 'desc' }
    });
};
