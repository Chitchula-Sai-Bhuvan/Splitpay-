import prisma from '../config/mysql';
import driver from '../config/neo4j';
import logger from '../utils/logger';
import { logActivity } from '../utils/auditLogger';

// Greedy debt minimization algorithm
// Returns a list of transactions needed to settle all debts
export const getSuggestedSettlements = async (groupId: number) => {
    const session = driver.session();
    try {
        // Fetch all debt relationships for the group (or just all users if relevant, filtering by group is harder 
        // in pure graph if OWES isn't properties by group. 
        // For now, assuming Global Debt Graph for simplicity as per common apps like Splitwise unless "Group" specific debts requested.
        // If we want group specific, we need (u)-[:OWES {groupId: 1}]->(v).
        // Let's assume Global Graph for simplified logic in this iteration.

        const result = await session.run(
            `MATCH (u:User)-[r:OWES]->(v:User) RETURN u.id as debtor, v.id as creditor, r.amount as amount`
        );

        const debts = result.records.map(r => ({
            debtor: r.get('debtor'),
            creditor: r.get('creditor'),
            amount: r.get('amount')
        }));

        // Calculate Net Balances
        const balances: Record<number, number> = {};

        debts.forEach(d => {
            const amount = Number(d.amount); // Neo4j numbers are objects/integers
            balances[d.debtor] = (balances[d.debtor] || 0) - amount;
            balances[d.creditor] = (balances[d.creditor] || 0) + amount;
        });

        // Split into debtors and creditors
        let debtors = Object.keys(balances).filter(k => balances[Number(k)] < -0.01).map(k => ({ id: Number(k), amount: balances[Number(k)] }));
        let creditors = Object.keys(balances).filter(k => balances[Number(k)] > 0.01).map(k => ({ id: Number(k), amount: balances[Number(k)] }));

        // Sort by magnitude (heuristic for fewer edges)
        debtors.sort((a, b) => a.amount - b.amount); // Ascending (most negative first)
        creditors.sort((a, b) => b.amount - a.amount); // Descending (most positive first)

        const suggestions = [];

        let i = 0; // debtor index
        let j = 0; // creditor index

        while (i < debtors.length && j < creditors.length) {
            const debtor = debtors[i];
            const creditor = creditors[j];

            // The amount to settle is the minimum of what debtor owes and what creditor is owed
            const amount = Math.min(Math.abs(debtor.amount), creditor.amount);

            suggestions.push({
                payerId: debtor.id,
                payeeId: creditor.id,
                amount: Number(amount.toFixed(2))
            });

            // Adjust remaining
            debtor.amount += amount;
            creditor.amount -= amount;

            // Move indices if settled
            if (Math.abs(debtor.amount) < 0.01) i++;
            if (creditor.amount < 0.01) j++;
        }

        return suggestions;

    } catch (error) {
        logger.error('Error calculating settlements:', error);
        throw error;
    } finally {
        await session.close();
    }
};

// New Function calling the SQL Cursor-based logic
export const getSuggestedSettlementsSQL = async (groupId: number) => {
    // Calling sp_generate_settlement_plan(groupId) which returns a result set
    const result = await prisma.$queryRaw`CALL sp_generate_settlement_plan(${groupId})`;
    return result;
};

export const settleDebt = async (payerId: number, payeeId: number, amount: number) => {
    // 1. Create MySQL Settlement Record using SP
    await prisma.$queryRaw`CALL sp_settle_expense(${payerId}, ${payeeId}, ${amount})`;

    // Fetch it back for return
    const settlement = await prisma.settlement.findFirst({
        where: { payerId, payeeId, amount },
        orderBy: { id: 'desc' },
        include: { payer: true, payee: true }
    });

    if (!settlement) throw new Error("Settlement failed in DB");

    // 2. Update Neo4j Graph
    // Deduct from OWES. If OWES doesn't exist, it means they are effectively prepaying or settling an indirect debt.
    // Ideally we reduce the direct link. If it doesn't exist, we might create a REVERSE link (CREDIT).
    // For simplicity: MATCH (payer)-[r:OWES]->(payee) SET r.amount = r.amount - $amount.
    // If r.amount < 0, delete it and create (payee)-[:OWES]->(payer) with abs(amount).
    // This is "Net Debt" logic.

    const session = driver.session();
    try {
        await session.run(
            `
            MERGE (payer:User {id: $payerId})
            MERGE (payee:User {id: $payeeId})
            MERGE (payer)-[r:OWES]->(payee)
            ON CREATE SET r.amount = -$amount
            ON MATCH SET r.amount = r.amount - $amount
            
            // Cleanup: if amount is 0, delete. If negative, flip.
            // This logic is tricky in one query without APOC.
            // Simplified: We accept negative OWES as credit.
            `,
            { payerId, payeeId, amount }
        );

        // Post-processing cleanup (optional but good for graph cleanliness)
        await session.run(`
            MATCH (u)-[r:OWES]->(v)
            WHERE r.amount = 0
            DELETE r
        `);
        await session.run(`
            MATCH (u)-[r:OWES]->(v)
            WHERE r.amount < 0
            CREATE (v)-[:OWES {amount: -r.amount}]->(u)
            DELETE r
        `);

        logger.info(`Settlement recorded: ${payerId} paid ${payeeId} ${amount}`);
    } catch (error) {
        logger.error('Neo4j settlement sync error:', error);
    } finally {
        await session.close();
    }

    // Audit Log
    await logActivity('SETTLEMENT_RECORDED', 'SETTLEMENT', settlement.id, payerId, {
        payeeId,
        amount,
        payerName: settlement.payer?.name || 'Unknown',
        payeeName: settlement.payee?.name || 'Unknown'
    });

    return settlement;
};

export const getRawGraph = async () => {
    const session = driver.session();
    try {
        // Return full graph of Users and OWES relationships
        const result = await session.run(
            `MATCH (u:User)-[r:OWES]->(v:User) RETURN u, r, v`
        );

        const nodesMap = new Map();
        const links: any[] = [];

        result.records.forEach(record => {
            const u = record.get('u').properties;
            const v = record.get('v').properties;
            const r = record.get('r').properties;

            // Neo4j integers need conversion
            const uId = Number(u.id);
            const vId = Number(v.id);

            if (!nodesMap.has(uId)) nodesMap.set(uId, { id: uId, name: u.name, val: 1 });
            if (!nodesMap.has(vId)) nodesMap.set(vId, { id: vId, name: v.name, val: 1 });

            links.push({
                source: uId,
                target: vId,
                amount: Number(r.amount)
            });
        });

        return {
            nodes: Array.from(nodesMap.values()),
            links
        };
    } catch (error) {
        logger.error('Error fetching raw graph:', error);
        throw error;
    } finally {
        await session.close();
    }
};

export const getUserStats = async (userId: number) => {
    const session = driver.session();
    try {
        // Calculate Total You Owe (You -> OWES -> Others)
        // debts: You owe Others (Others paid for you)
        const youOweResult = await session.run(
            `MATCH (me:User {id: $userId})-[r:OWES]->(other) 
             RETURN sum(r.amount) as total, collect({id: other.id, name: other.name, amount: r.amount}) as details`,
            { userId: Number(userId) }
        );
        const totalYouOwe = youOweResult.records[0]?.get('total') || 0;
        const debtsRaw = youOweResult.records[0]?.get('details') || [];
        const debts = debtsRaw.map((d: any) => ({
            id: Number(d.id),
            name: d.name || 'Unknown',
            amount: Number(d.amount)
        }));

        // Calculate Total Owed To You (Others -> OWES -> You)
        // credits: Others owe You (You paid for them)
        const owedToYouResult = await session.run(
            `MATCH (other)-[r:OWES]->(me:User {id: $userId}) 
             RETURN sum(r.amount) as total, collect({id: other.id, name: other.name, amount: r.amount}) as details`,
            { userId: Number(userId) }
        );
        const totalOwedToYou = owedToYouResult.records[0]?.get('total') || 0;
        const creditsRaw = owedToYouResult.records[0]?.get('details') || [];
        const credits = creditsRaw.map((d: any) => ({
            id: Number(d.id),
            name: d.name || 'Unknown',
            amount: Number(d.amount)
        }));

        // Get Active Groups Count (MySQL)
        const activeGroups = await prisma.group.count({
            where: { members: { some: { userId: Number(userId) } } }
        });

        return {
            totalYouOwe: Number(totalYouOwe),
            totalOwedToYou: Number(totalOwedToYou),
            activeGroups,
            debts,   // You owe these people
            credits  // These people owe you
        };
    } catch (error) {
        logger.error('Error fetching user stats:', error);
        // Do not throw, return 0s to prevent dashboard crash
        return { totalYouOwe: 0, totalOwedToYou: 0, activeGroups: 0, debts: [], credits: [] };
    } finally {
        await session.close();
    }
};
