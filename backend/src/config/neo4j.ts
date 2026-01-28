import neo4j from 'neo4j-driver';
import logger from '../utils/logger';

const uri = process.env.NEO4J_URI || 'bolt://localhost:7687';
const user = process.env.NEO4J_USER || 'neo4j';
const password = process.env.NEO4J_PASSWORD || 'password';

const driver = neo4j.driver(uri, neo4j.auth.basic(user, password));

export const connectNeo4j = async () => {
    try {
        await driver.verifyConnectivity();
        logger.info('✅ Neo4j connected');
    } catch (error) {
        logger.error('❌ Neo4j connection error:', error);
    }
};

export const getNeo4jSession = () => driver.session();
export default driver;
