// Tests never read the developer's .env and never default to a real database.
process.env.NODE_ENV = 'test';
