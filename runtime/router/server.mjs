import {DynamoDBClient, GetItemCommand} from '@aws-sdk/client-dynamodb';
import {createRouter} from './router.mjs';

const table = process.env.ROUTE_TABLE;
if (!table) throw new Error('Route table is required.');
const client = new DynamoDBClient({maxAttempts: 2});
const entries = new Map();
const lookup = async host => {
  const hit = entries.get(host);
  if (hit && hit.expires > Date.now()) return hit.value;
  const result = await client.send(new GetItemCommand({TableName: table, Key: {pk: {S: `HOST#${host}`}}, ConsistentRead: true}), {abortSignal: AbortSignal.timeout(3000)});
  const item = result.Item;
  const value = item ? {service: item.service?.S, port: Number(item.port?.N), tenant: item.tenant?.S} : null;
  // Bounded routing cache only; never cache customer responses or failures.
  if (entries.size >= 10000) entries.delete(entries.keys().next().value);
  entries.set(host, {value, expires: Date.now() + (value ? 10000 : 1000)});
  return value;
};
const server = createRouter({lookup, namespace: process.env.SERVICE_NAMESPACE, originSecret: process.env.ORIGIN_SECRET, allowCdnOverride: process.env.ALLOW_CDN_HOST_OVERRIDE === 'true'});
server.listen(8080, '0.0.0.0', () => console.log('AppHub tenant router ready'));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { server.close(); setTimeout(() => process.exit(0), 25000).unref(); });
