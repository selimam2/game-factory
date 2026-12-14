// DynamoDB storage for core.mjs. The AWS SDK v3 ships with the Lambda Node.js runtime.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, DeleteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export function dynamoStore(table, client = new DynamoDBClient({})) {
  const doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  const conflict = (e) => e?.name === 'ConditionalCheckFailedException';
  return {
    async get(pk) {
      return (await doc.send(new GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true }))).Item || null;
    },
    async put(item, { ifAbsent = false } = {}) {
      try {
        await doc.send(new PutCommand({ TableName: table, Item: item, ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}) }));
      } catch (e) {
        if (conflict(e)) throw Object.assign(new Error('exists'), { code: 'exists' });
        throw e;
      }
    },
    async update(pk, set = {}, remove = [], { ifExists = false, ifAcct, ifBelow } = {}) {
      const names = {}, values = {}, sets = [], rems = [];
      Object.entries(set).forEach(([k, v], i) => { names['#s' + i] = k; values[':s' + i] = v; sets.push(`#s${i} = :s${i}`); });
      remove.forEach((k, i) => { names['#r' + i] = k; rems.push('#r' + i); });
      if (!sets.length && !rems.length) return;
      const cond = [];
      if (ifExists) cond.push('attribute_exists(pk)');
      if (ifAcct !== undefined) { names['#acct'] = 'acct'; values[':acct'] = ifAcct; cond.push('#acct = :acct'); }
      if (ifBelow !== undefined) { names['#lbs'] = 'lbs'; values[':below'] = ifBelow; cond.push('#lbs < :below'); }
      await doc.send(new UpdateCommand({
        TableName: table, Key: { pk },
        UpdateExpression: [sets.length ? 'SET ' + sets.join(', ') : '', rems.length ? 'REMOVE ' + rems.join(', ') : ''].filter(Boolean).join(' '),
        ExpressionAttributeNames: names,
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        ...(cond.length ? { ConditionExpression: cond.join(' AND ') } : {}),
      }));
    },
    async del(pk) {
      await doc.send(new DeleteCommand({ TableName: table, Key: { pk } }));
    },
    // GSI reads are eventually consistent: callers never rely on an item they wrote in the same request.
    async byAccount(acct, prefix) {
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(new QueryCommand({
          TableName: table, IndexName: 'byAccount', ExclusiveStartKey,
          KeyConditionExpression: 'acct = :a AND begins_with(gsk, :p)',
          ExpressionAttributeValues: { ':a': acct, ':p': prefix },
        }));
        out.push(...(r.Items || []));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    // Leaderboard GSI: highest scores first.
    async top(lb, limit) {
      const r = await doc.send(new QueryCommand({
        TableName: table, IndexName: 'leaderboard', ScanIndexForward: false, Limit: limit,
        KeyConditionExpression: 'lb = :l', ExpressionAttributeValues: { ':l': lb },
      }));
      return r.Items || [];
    },
    // Rows next to a score on a board: the n closest above, up to n + 1 equal, the n closest below.
    async near(lb, score, n) {
      const q = (cond, asc, limit) => doc.send(new QueryCommand({
        TableName: table, IndexName: 'leaderboard', ScanIndexForward: asc, Limit: limit,
        KeyConditionExpression: 'lb = :l AND lbs ' + cond + ' :s', ExpressionAttributeValues: { ':l': lb, ':s': score },
      })).then((r) => r.Items || []);
      const [above, same, below] = await Promise.all([q('>', true, n), q('=', true, n + 1), q('<', false, n)]);
      return { above, same, below };
    },
    // Every row of a board, best first (paged).
    async all(lb) {
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await doc.send(new QueryCommand({
          TableName: table, IndexName: 'leaderboard', ScanIndexForward: false, ExclusiveStartKey,
          KeyConditionExpression: 'lb = :l', ExpressionAttributeValues: { ':l': lb },
        }));
        out.push(...(r.Items || []));
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    async countAbove(lb, score) {
      let n = 0, ExclusiveStartKey;
      do {
        const r = await doc.send(new QueryCommand({
          TableName: table, IndexName: 'leaderboard', Select: 'COUNT', ExclusiveStartKey,
          KeyConditionExpression: 'lb = :l AND lbs > :s', ExpressionAttributeValues: { ':l': lb, ':s': score },
        }));
        n += r.Count || 0;
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return n;
    },
  };
}
