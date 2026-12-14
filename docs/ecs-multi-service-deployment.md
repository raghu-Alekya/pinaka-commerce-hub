# Pinaka ECS multi-service deployment

## Current deployment

AWS account `970547363057`, region `us-east-1`, ECS cluster `pinaka-commerce-hub`.

The existing ECS Auto Scaling group was upgraded from `t4g.small` to one `t4g.large` host. An instance refresh completed successfully, the merchant service remained healthy, and the ASG maximum is capped at one instance to control scale-out cost. This is a Graviton ARM64 host. The database and Redis remain on the separate Ubuntu EC2 host in the VPC; no NAT gateway was added.

The 12 non-merchant ECR repositories have immutable images built for `linux/arm64`. The Redis clients were updated to read `REDIS_PASSWORD`. The current image tags are `ecs-20261214-001`, except order-service, which uses `ecs-20261214-002` because its runtime-flags module was missing from this branch.

| ECS service | State | Task definition | Image tag |
| --- | --- | --- | --- |
| `pinaka-admin-api` | Running, healthy | `pinaka-admin-api:1` | `ecs-20261214-001` |
| `pinaka-analytics-service` | Deployment failed: missing database table | `pinaka-analytics-service:1` | `ecs-20261214-001` |
| `pinaka-auth-service` | Running, healthy | `pinaka-auth-service:1` | `ecs-20261214-001` |
| `pinaka-connector-service` | Running, healthy | `pinaka-connector-service:1` | `ecs-20261214-001` |
| `pinaka-gateway` | Running, healthy | `pinaka-gateway:1` | `ecs-20261214-001` |
| `pinaka-inventory-service` | Deployment failed: missing database table | `pinaka-inventory-service:1` | `ecs-20261214-001` |
| `pinaka-loyalty-service` | Deployment failed: missing database table | `pinaka-loyalty-service:1` | `ecs-20261214-001` |
| `pinaka-menu-service` | Deployment failed: missing database table | `pinaka-menu-service:1` | `ecs-20261214-001` |
| `pinaka-notification-service` | Running, healthy | `pinaka-notification-service:1` | `ecs-20261214-001` |
| `pinaka-order-service` | Running, healthy; schema setup is disabled | `pinaka-order-service:2` | `ecs-20261214-002` |
| `pinaka-pos-integration-service` | Running, healthy | `pinaka-pos-integration-service:1` | `ecs-20261214-001` |
| `pinaka-staff-service` | Deployment failed: missing database table | `pinaka-staff-service:1` | `ecs-20261214-001` |

The five failed services need their service-owned PostgreSQL tables created. Their task definitions keep TypeORM schema synchronization disabled. An attempt to register task definitions with synchronization enabled was rejected by automatic approval review because it could change existing tables, indexes, and foreign keys in the shared database. Use a reviewed migration or obtain explicit approval before enabling schema synchronization. The repository's database helper has migration and legacy-schema behavior beyond simply creating empty tables.

Order-service was redeployed with its missing `src/config/runtime-flags.ts` module included. Its ECS task requires PostgreSQL and has startup schema changes disabled; its health check passes, but order APIs that depend on absent order tables are not ready for use.

## Network and access

- ECS tasks use the EC2 capacity provider with bridge networking and dynamic host ports.
- No load balancer, DNS name, HTTPS endpoint, Cloud Map namespace, or public ingress is configured. The services are not reachable from the internet.
- The gateway currently calls order-service at `http://localhost:3002`. In separate ECS containers, that URL points back to the gateway container. Configure service discovery or a service URL before relying on gateway order routes.
- The ECS host security group has no public inbound application rules. PostgreSQL and Redis remain restricted to the ECS security group.

## Secrets and logs

The `PinakaServicesExecutionRole` task execution role can pull Pinaka ECR images, write the service log groups, and read only the required SSM parameters. Do not put secret values in task-definition environment fields or commit them to the repo.

SSM Parameter Store SecureStrings used by the tasks:

- `/pinaka/merchant-service/postgres-password`
- `/pinaka/merchant-service/redis-password`
- `/pinaka/shared/auth-jwt-secret`
- `/pinaka/shared/auth-refresh-jwt-secret`

CloudWatch log groups are named `/ecs/pinaka/<service>` and retain logs for seven days.

## Build and push a new image

Run from the repository root. Always use a fresh tag because ECR repositories reject tag overwrites.

```bash
REGION=us-east-1
ACCOUNT_ID=970547363057
SERVICE=order-service
PORT=3002
TAG=ecs-YYYYMMDD-NNN
IMAGE="$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com/pinaka/$SERVICE:$TAG"

aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "$ACCOUNT_ID.dkr.ecr.$REGION.amazonaws.com"

docker build --platform linux/arm64 \
  --build-arg APP_NAME="$SERVICE" \
  --build-arg APP_PORT="$PORT" \
  -f docker/service.Dockerfile \
  -t "$IMAGE" .
docker push "$IMAGE"
```

The service name and port must match the service map in the ECS task definition. Current ports: gateway 3000, connector 3001, order 3002, merchant 3003, menu 3004, inventory 3005, analytics 3006, loyalty and POS integration 3007, notification 3008, admin API and staff 3009, auth 3010.

## Update an ECS service

1. Build and push the image with a new immutable tag.
2. In the AWS Console, open **ECS → Clusters → pinaka-commerce-hub → Task definitions**.
3. Open the matching `pinaka-<service>` family and create a new revision. Change the image URI to the new ECR tag; keep ARM64, secret references, health check, logs, and resource settings.
4. Open **ECS → Clusters → pinaka-commerce-hub → Services → pinaka-<service> → Update** and select the new task-definition revision. Wait for the deployment to complete and the task health check to pass.
5. Confirm the task in CloudWatch Logs at `/ecs/pinaka/<service>`.

Equivalent service update after registering a new task-definition revision:

```bash
aws ecs update-service \
  --cluster pinaka-commerce-hub \
  --service pinaka-order-service \
  --task-definition pinaka-order-service:REVISION \
  --region us-east-1
```

## Troubleshooting and scaling

```bash
aws ecs describe-services --cluster pinaka-commerce-hub \
  --services pinaka-order-service --region us-east-1
aws ecs list-tasks --cluster pinaka-commerce-hub \
  --service-name pinaka-order-service --region us-east-1
aws logs tail /ecs/pinaka/order-service --since 30m --follow --region us-east-1
```

The ASG is intentionally capped at one `t4g.large`. If tasks stay pending for lack of CPU or memory, inspect ECS remaining resources before changing the ASG or instance type; scaling out creates additional EC2 charges. The current workload uses a single EC2 host and is not highly available.

Before opening application access, plan a private service-discovery path, configure the gateway's order-service URL, then add HTTPS and the agreed IP allowlist through an ingress component. This deployment did not create public ingress.
