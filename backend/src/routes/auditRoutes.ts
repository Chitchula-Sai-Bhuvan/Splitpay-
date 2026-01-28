import express, { Request, Response } from 'express';
import AuditLog from '../models/AuditLog';
import * as groupService from '../services/groupService';
import { authenticateToken } from '../middleware/auth';

const router = express.Router();

// Define custom request interface here or import it if shared
interface AuthRequest extends Request {
    user?: {
        userId: number;
        email: string;
    };
}

router.get('/', authenticateToken, async (req: Request, res: Response) => {
    try {
        const authReq = req as AuthRequest;
        const userId = authReq.user!.userId; // Guaranteed by middleware

        // 1. Get User's Groups to filter relevant Group/Expense events
        const userGroups = await groupService.getUserGroups(userId);
        const groupIds = userGroups.map(g => g.id);

        // 2. Build Complex Filter
        const query = {
            $or: [
                { userId: userId },
                { 'details.payeeId': userId },
                { entity: 'GROUP', entityId: { $in: groupIds } },
                { entity: 'EXPENSE', 'details.groupId': { $in: groupIds } }
            ]
        };

        // Fetch latest 20 logs
        const logs = await AuditLog.find(query)
            .sort({ timestamp: -1 })
            .limit(20);

        res.json(logs);
    } catch (error) {
        console.error('Audit fetch error:', error);
        res.status(500).json({ error: 'Failed to fetch audit logs' });
    }
});

export default router;
