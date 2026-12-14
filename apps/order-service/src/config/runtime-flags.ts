/**
 * Keep schema changes enabled by default for local development. ECS deployments
 * can disable startup DDL and run a dedicated migration process instead.
 */
export function orderSchemaChangesOnStartup(): boolean {
  return process.env.ORDER_SERVICE_SCHEMA_ON_STARTUP !== 'false';
}

/**
 * Production tasks must fail startup when PostgreSQL is unavailable so orders
 * are not silently accepted into the in-memory development fallback.
 */
export function orderDbRequired(): boolean {
  return process.env.ORDER_SERVICE_REQUIRE_DB === 'true' || process.env.NODE_ENV === 'production';
}
