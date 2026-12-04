const fs = require('fs');
const https = require('https');
const path = require('path');

const API_HOST = 'ssapi.shipstation.com';
const STORE_NAMES = ['Tappi', 'Tappi *Manual'];
const ORDER_STATUSES = ['awaiting_shipment'];
const PAGE_SIZE = 500;
const MAX_ATTEMPTS = 5;
const OUTPUT_DIR = path.join(__dirname, 'output');

const TAGS = {
  preschooler: 'Tappi-Preschooler',
  starter: 'Tappi-Starter',
  pen: 'Tappi-Pen',
  bigBook: 'Tappi-BigBook',
  book: 'Tappi-Book',
  lang: 'Tappi-Lang',
};

const RULES = [
  {
    name: 'Tappi 12x12x4 - Preschooler (1-2 items)',
    minQuantity: 1,
    maxQuantity: 2,
    includeTags: [TAGS.preschooler],
    excludeTags: [TAGS.starter],
    dimensions: { length: 12, width: 12, height: 4 },
    weightAdjustmentOz: 7,
  },
  {
    name: 'Tappi 12x12x6 - Preschooler (3-6 items)',
    minQuantity: 3,
    maxQuantity: 6,
    includeTags: [TAGS.preschooler],
    excludeTags: [],
    dimensions: { length: 12, width: 12, height: 6 },
    weightAdjustmentOz: 8,
  },
  {
    name: 'Tappi 12x12x6 - Preschooler & Starter',
    minQuantity: 2,
    maxQuantity: 2,
    includeTags: [TAGS.preschooler, TAGS.starter],
    excludeTags: [],
    dimensions: { length: 12, width: 12, height: 6 },
    weightAdjustmentOz: 8,
  },
  {
    name: 'Tappi 12x10x4 - Starter (1-2 items)',
    minQuantity: 1,
    maxQuantity: 2,
    includeTags: [TAGS.starter],
    excludeTags: [TAGS.preschooler],
    dimensions: { length: 12, width: 10, height: 4 },
    weightAdjustmentOz: 6,
  },
  {
    name: 'Tappi 12x10x4 - Starter (3-6 items)',
    minQuantity: 3,
    maxQuantity: 6,
    includeTags: [TAGS.starter],
    excludeTags: [TAGS.preschooler],
    dimensions: { length: 12, width: 10, height: 6 },
    weightAdjustmentOz: 7,
  },
  {
    name: 'Tappi 8x6x3 - Pen Only',
    minQuantity: 1,
    maxQuantity: 1,
    includeTags: [TAGS.pen],
    excludeTags: [],
    dimensions: { length: 8, width: 6, height: 3 },
    weightAdjustmentOz: 4,
  },
  {
    name: 'Tappi 12x9x4 - Big Books (1-3 items)',
    minQuantity: 1,
    maxQuantity: 3,
    includeTags: [TAGS.bigBook],
    excludeTags: [TAGS.preschooler, TAGS.starter],
    dimensions: { length: 12, width: 9, height: 4 },
    weightAdjustmentOz: 6,
  },
  {
    name: 'Tappi 12x9x6 - Big Books (4-6 items)',
    minQuantity: 4,
    maxQuantity: 6,
    includeTags: [TAGS.bigBook],
    excludeTags: [TAGS.preschooler, TAGS.starter],
    dimensions: { length: 12, width: 9, height: 6 },
    weightAdjustmentOz: 7,
  },
  {
    name: 'Tappi 9x9x4 - Books (1-3 items)',
    minQuantity: 1,
    maxQuantity: 3,
    includeTags: [TAGS.book],
    excludeTags: [TAGS.bigBook, TAGS.preschooler, TAGS.starter],
    dimensions: { length: 9, width: 9, height: 4 },
    weightAdjustmentOz: 5,
  },
  {
    name: 'Tappi 9x9x6 - Books (4-6 items)',
    minQuantity: 4,
    maxQuantity: 6,
    includeTags: [TAGS.book],
    excludeTags: [TAGS.bigBook, TAGS.preschooler, TAGS.starter],
    dimensions: { length: 9, width: 9, height: 6 },
    weightAdjustmentOz: 6,
  },
  {
    name: 'Tappi 15x11x1 - Lang (1 or more)',
    minQuantity: 1,
    maxQuantity: Infinity,
    includeTags: [TAGS.lang],
    excludeTags: [TAGS.bigBook, TAGS.book, TAGS.pen, TAGS.preschooler, TAGS.starter],
    dimensions: { length: 15, width: 11, height: 1 },
    weightAdjustmentOz: 3,
  },
];

loadEnvFile(path.join(__dirname, '.env'));
const args = parseArgs(process.argv.slice(2));
const authHeader = buildAuthHeader();

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

async function main() {
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const mode = args.apply ? 'apply' : 'dry-run';
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  console.log(`Mode: ${mode}`);

  const tagNamesById = await getTagNamesById();
  const storeNamesById = await getStoreNamesById();
  const allOrders = await getOrders([...storeNamesById.keys()]);
  const orders = args.orderNumbers
    ? allOrders.filter((order) => args.orderNumbers.has(order.orderNumber))
    : allOrders;
  console.log(`Fetched ${allOrders.length} orders, evaluating ${orders.length}`);

  const productsBySku = await getProductsBySku(collectSkus(orders), tagNamesById);
  printProducts(productsBySku);

  const plans = orders.map((order) => ({
    order,
    plan: planOrder(order, tagNamesById, storeNamesById, productsBySku),
  }));

  if (args.apply) {
    await applyPlans(plans, runId, (order) => planOrder(order, tagNamesById, storeNamesById, productsBySku));
  }

  const reportPath = path.join(OUTPUT_DIR, `report-${mode}-${runId}.csv`);
  writeReport(reportPath, plans.map(({ plan }) => plan));
  printSummary(plans.map(({ plan }) => plan));
  console.log(`Report written to ${reportPath}`);
}

async function applyPlans(plans, runId, replanOrder) {
  const backupPath = path.join(OUTPUT_DIR, `backup-${runId}.jsonl`);
  const updates = plans
    .filter(({ plan }) => ['update', 'add_tags'].includes(plan.action))
    .sort((first, second) => new Date(second.order.orderDate) - new Date(first.order.orderDate));
  const limitedUpdates = args.limit ? updates.slice(0, args.limit) : updates;
  console.log(`Applying ${limitedUpdates.length} of ${updates.length} updates (backup: ${backupPath})`);

  for (const [index, entry] of limitedUpdates.entries()) {
    const progress = `[${index + 1}/${limitedUpdates.length}]`;

    try {
      const order = await request('GET', `/orders/${entry.order.orderId}`);
      const plan = replanOrder(order);
      entry.order = order;
      entry.plan = plan;

      if (!ORDER_STATUSES.includes(order.orderStatus) || !['update', 'add_tags'].includes(plan.action)) {
        plan.result = 'skipped_on_refetch';
        console.log(`${progress} Skipped order ${order.orderNumber} (now ${order.orderStatus}, ${plan.action})`);
        continue;
      }

      fs.appendFileSync(backupPath, JSON.stringify(order) + '\n');

      const updatedOrder = await request('POST', '/orders/createorder', buildUpdatedOrder(order, plan));
      const verificationErrors = verifyUpdatedOrder(order, updatedOrder, plan);

      if (verificationErrors.length) {
        plan.result = 'verification_failed';
        plan.notes = verificationErrors.join('; ');
        console.error(`Order ${order.orderNumber} failed verification: ${plan.notes}. Stopping.`);
        return;
      }

      plan.result = 'updated';
      console.log(`${progress} Updated order ${order.orderNumber}`);
    } catch (error) {
      entry.plan.result = 'error';
      entry.plan.notes = error.message;
      console.error(`Order ${entry.order.orderNumber} failed: ${error.message}. Stopping.`);
      return;
    }
  }
}

function planOrder(order, tagNamesById, storeNamesById, productsBySku) {
  const plan = {
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    orderStatus: order.orderStatus,
    storeName: storeNamesById.get(order.advancedOptions && order.advancedOptions.storeId) || '',
    action: '',
    result: '',
    ruleName: '',
    totalQuantity: 0,
    effectiveTags: [],
    tagIdsToAdd: [],
    tagsToAdd: [],
    currentWeightOz: toOunces(order.weight),
    targetWeightOz: null,
    currentDimensions: formatDimensions(order.dimensions),
    targetDimensions: '',
    notes: '',
  };

  const orderTagIds = new Set(order.tagIds || []);
  const tags = new Set([...orderTagIds].map((tagId) => tagNamesById.get(tagId)).filter(Boolean));
  const tagIdsToAdd = new Set();
  const physicalItems = (order.items || []).filter((item) => !item.adjustment);
  const unresolvedItems = [];
  let itemWeightOz = 0;

  for (const item of physicalItems) {
    const product = productsBySku.get(cleanString(item.sku));
    plan.totalQuantity += item.quantity || 0;

    if (!product || !(product.weightOz > 0)) {
      unresolvedItems.push(cleanString(item.sku) || `(no SKU) ${item.name}`);
      continue;
    }

    itemWeightOz += product.weightOz * item.quantity;
    product.tags.forEach((tag) => {
      tags.add(tag.name);
      if (!orderTagIds.has(tag.tagId)) tagIdsToAdd.add(tag.tagId);
    });
  }

  plan.effectiveTags = [...tags].filter((tagName) => tagName.startsWith('Tappi-')).sort();

  if (unresolvedItems.length) {
    plan.action = 'skip_unresolved_items';
    plan.notes = `No product weight found for: ${unresolvedItems.join(', ')}`;
    return plan;
  }

  plan.tagIdsToAdd = [...tagIdsToAdd];
  plan.tagsToAdd = plan.tagIdsToAdd.map((tagId) => tagNamesById.get(tagId)).sort();

  const matchingRules = RULES.filter((rule) => matchesRule(rule, plan.totalQuantity, tags));

  if (!matchingRules.length) {
    plan.action = plan.tagIdsToAdd.length ? 'add_tags' : 'unchanged';
    plan.notes = 'No matching rule';
    return plan;
  }

  if (matchingRules.length > 1) {
    plan.action = 'skip_multiple_rules';
    plan.notes = matchingRules.map((rule) => rule.name).join(' | ');
    return plan;
  }

  const rule = matchingRules[0];
  plan.ruleName = rule.name;
  plan.targetWeightOz = roundTo(itemWeightOz + rule.weightAdjustmentOz, 2);
  plan.targetDimensions = formatDimensions(rule.dimensions);
  plan.targetDimensionsValue = rule.dimensions;

  const weightMatches = Math.abs((plan.currentWeightOz || 0) - plan.targetWeightOz) < 0.01;
  const dimensionsMatch = plan.currentDimensions === plan.targetDimensions;
  if (!weightMatches || !dimensionsMatch) {
    plan.action = 'update';
  } else {
    plan.action = plan.tagIdsToAdd.length ? 'add_tags' : 'unchanged';
  }

  return plan;
}

function matchesRule(rule, totalQuantity, tags) {
  return (
    totalQuantity >= rule.minQuantity &&
    totalQuantity <= rule.maxQuantity &&
    rule.includeTags.every((tagName) => tags.has(tagName)) &&
    rule.excludeTags.every((tagName) => !tags.has(tagName))
  );
}

function buildUpdatedOrder(order, plan) {
  const updatedOrder = { ...order, tagIds: getExpectedTagIds(order, plan) };

  if (plan.action === 'update') {
    updatedOrder.weight = { value: plan.targetWeightOz, units: 'ounces' };
    updatedOrder.dimensions = { units: 'inches', ...plan.targetDimensionsValue };
  }

  return updatedOrder;
}

function getExpectedTagIds(order, plan) {
  return [...new Set([...(order.tagIds || []), ...plan.tagIdsToAdd])];
}

function verifyUpdatedOrder(originalOrder, updatedOrder, plan) {
  const errors = [];

  if (!updatedOrder || updatedOrder.orderId !== originalOrder.orderId) {
    errors.push(`orderId changed (${originalOrder.orderId} -> ${updatedOrder && updatedOrder.orderId})`);
    return errors;
  }

  const expectedWeightOz = plan.action === 'update' ? plan.targetWeightOz : toOunces(originalOrder.weight);
  const expectedDimensions = plan.action === 'update' ? plan.targetDimensions : formatDimensions(originalOrder.dimensions);

  if (Math.abs((toOunces(updatedOrder.weight) || 0) - (expectedWeightOz || 0)) >= 0.01) {
    errors.push(`weight is ${toOunces(updatedOrder.weight)}, expected ${expectedWeightOz}`);
  }

  if (formatDimensions(updatedOrder.dimensions) !== expectedDimensions) {
    errors.push(`dimensions are ${formatDimensions(updatedOrder.dimensions)}, expected ${expectedDimensions}`);
  }

  const expectedTagIds = getExpectedTagIds(originalOrder, plan);
  if (!haveSameValues(expectedTagIds, updatedOrder.tagIds)) {
    errors.push(`tagIds are ${updatedOrder.tagIds}, expected ${expectedTagIds}`);
  }

  if (updatedOrder.orderStatus !== originalOrder.orderStatus) {
    errors.push(`orderStatus changed (${originalOrder.orderStatus} -> ${updatedOrder.orderStatus})`);
  }

  if ((updatedOrder.items || []).length !== (originalOrder.items || []).length) {
    errors.push('item count changed');
  }

  const originalStoreId = originalOrder.advancedOptions && originalOrder.advancedOptions.storeId;
  const updatedStoreId = updatedOrder.advancedOptions && updatedOrder.advancedOptions.storeId;
  if (originalStoreId !== updatedStoreId) {
    errors.push(`storeId changed (${originalStoreId} -> ${updatedStoreId})`);
  }

  return errors;
}

async function getTagNamesById() {
  const tags = await request('GET', '/accounts/listtags');
  return new Map(tags.map((tag) => [tag.tagId, tag.name]));
}

async function getStoreNamesById() {
  const stores = await request('GET', '/stores?showInactive=true');
  const matchingStores = stores.filter((store) => STORE_NAMES.includes(store.storeName));
  const missingStoreNames = STORE_NAMES.filter(
    (storeName) => !matchingStores.some((store) => store.storeName === storeName)
  );

  if (missingStoreNames.length) {
    const availableStoreNames = stores.map((store) => store.storeName).join(', ');
    throw new Error(`Stores not found: ${missingStoreNames.join(', ')}. Available: ${availableStoreNames}`);
  }

  return new Map(matchingStores.map((store) => [store.storeId, store.storeName]));
}

async function getOrders(storeIds) {
  const ordersById = new Map();

  for (const storeId of storeIds) {
    for (const orderStatus of ORDER_STATUSES) {
      let page = 1;
      let pages = 1;

      while (page <= pages) {
        const query = new URLSearchParams({ storeId, orderStatus, pageSize: PAGE_SIZE, page });
        const response = await request('GET', `/orders?${query}`);
        response.orders.forEach((order) => ordersById.set(order.orderId, order));
        pages = response.pages || 1;
        page += 1;
      }
    }
  }

  return [...ordersById.values()].filter((order) => order.orderStatus !== 'shipped');
}

function collectSkus(orders) {
  const skus = new Set();

  orders.forEach((order) => {
    (order.items || []).forEach((item) => {
      const sku = cleanString(item.sku);
      if (!item.adjustment && sku) skus.add(sku);
    });
  });

  return [...skus].sort();
}

async function getProductsBySku(skus, tagNamesById) {
  const productsBySku = new Map();

  for (const sku of skus) {
    const query = new URLSearchParams({ sku, showInactive: true, pageSize: PAGE_SIZE });
    const response = await request('GET', `/products?${query}`);
    const exactMatches = response.products.filter((product) => cleanString(product.sku) === sku);
    const activeMatches = exactMatches.filter((product) => product.active);
    const candidates = activeMatches.length ? activeMatches : exactMatches;

    if (candidates.length !== 1) {
      console.warn(`SKU ${sku}: expected 1 product, found ${candidates.length}. Orders with it will be skipped.`);
      continue;
    }

    const product = candidates[0];
    productsBySku.set(sku, {
      sku,
      weightOz: product.weightOz,
      tags: (product.tags || [])
        .filter((tag) => tagNamesById.has(tag.tagId))
        .map((tag) => ({ tagId: tag.tagId, name: tagNamesById.get(tag.tagId) })),
    });
  }

  return productsBySku;
}

function printProducts(productsBySku) {
  console.log('Product weights and tags used for evaluation:');
  console.table(
    [...productsBySku.values()].map((product) => ({
      sku: product.sku,
      weightOz: product.weightOz,
      tags: product.tags.map((tag) => tag.name).join(', '),
    }))
  );
}

function printSummary(plans) {
  const counts = {};
  plans.forEach((plan) => {
    const key = plan.result ? `${plan.action} -> ${plan.result}` : plan.action;
    counts[key] = (counts[key] || 0) + 1;
  });
  console.log('Summary:');
  console.table(counts);

  const ruleCounts = {};
  plans
    .filter((plan) => ['update', 'add_tags'].includes(plan.action))
    .forEach((plan) => {
      const key = `${plan.ruleName || '(no rule)'} [${plan.action}]`;
      ruleCounts[key] = (ruleCounts[key] || 0) + 1;
    });
  console.log('Changes by rule:');
  console.table(ruleCounts);
}

function writeReport(reportPath, plans) {
  const columns = [
    'orderNumber',
    'orderId',
    'orderStatus',
    'storeName',
    'action',
    'result',
    'ruleName',
    'totalQuantity',
    'effectiveTags',
    'tagsToAdd',
    'currentWeightOz',
    'targetWeightOz',
    'currentDimensions',
    'targetDimensions',
    'notes',
  ];
  const lines = [columns.join(',')].concat(
    plans.map((plan) =>
      columns
        .map((column) => {
          const value = Array.isArray(plan[column]) ? plan[column].join(' | ') : plan[column];
          return csvEscape(value);
        })
        .join(',')
    )
  );

  fs.writeFileSync(reportPath, lines.join('\n') + '\n');
}

async function request(method, apiPath, body) {
  for (let attempt = 1; ; attempt += 1) {
    const response = await sendRequest(method, apiPath, body);
    const remaining = Number(response.headers['x-rate-limit-remaining']);
    const resetSeconds = Number(response.headers['x-rate-limit-reset']) || 60;

    if (response.statusCode === 429 && attempt < MAX_ATTEMPTS) {
      console.log(`Rate limited, waiting ${resetSeconds + 1}s`);
      await sleep((resetSeconds + 1) * 1000);
      continue;
    }

    if (response.statusCode >= 500 && attempt < MAX_ATTEMPTS) {
      await sleep(attempt * 5000);
      continue;
    }

    if (response.statusCode >= 400) {
      throw new Error(`${method} ${apiPath} failed (${response.statusCode}): ${response.body}`);
    }

    if (Number.isFinite(remaining) && remaining <= 1) {
      await sleep((resetSeconds + 1) * 1000);
    }

    return response.body ? JSON.parse(response.body) : null;
  }
}

function sendRequest(method, apiPath, body) {
  const payload = body ? JSON.stringify(body) : null;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: API_HOST,
        path: apiPath,
        method,
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
          ...(payload && {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }),
        },
      },
      (res) => {
        let responseBody = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          responseBody += chunk;
        });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: responseBody }));
      }
    );

    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;

  fs.readFileSync(envPath, 'utf8')
    .split('\n')
    .forEach((line) => {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2];
    });
}

function buildAuthHeader() {
  const apiKey = process.env.SHIPSTATION_API_KEY;
  const apiSecret = process.env.SHIPSTATION_API_SECRET;

  if (!apiKey || !apiSecret) {
    console.error('Set SHIPSTATION_API_KEY and SHIPSTATION_API_SECRET environment variables.');
    process.exit(1);
  }

  return 'Basic ' + Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
}

function parseArgs(argv) {
  const parsed = { apply: false, limit: null, orderNumbers: null };

  argv.forEach((arg) => {
    const [key, value] = arg.split('=');
    if (key === '--apply') parsed.apply = true;
    if (key === '--limit') parsed.limit = Number(value);
    if (key === '--orders') parsed.orderNumbers = new Set(value.split(',').map(cleanString).filter(Boolean));
  });

  return parsed;
}

function toOunces(weight) {
  if (!weight || weight.value === null || weight.value === undefined) return null;

  const conversions = { ounces: 1, pounds: 16, grams: 0.035274 };
  return roundTo(weight.value * (conversions[weight.units] || 1), 2);
}

function formatDimensions(dimensions) {
  if (!dimensions || !dimensions.length || !dimensions.width || !dimensions.height) return '';
  return `${Number(dimensions.length)}x${Number(dimensions.width)}x${Number(dimensions.height)}`;
}

function haveSameValues(first, second) {
  const firstValues = [...(first || [])].sort();
  const secondValues = [...(second || [])].sort();
  return firstValues.length === secondValues.length && firstValues.every((value, index) => value === secondValues[index]);
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function cleanString(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const stringValue = String(value);
  return /[",\n]/.test(stringValue) ? `"${stringValue.replace(/"/g, '""')}"` : stringValue;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
