import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { categories, findProduct, products } from './catalog.js';

const app = express();
const PORT = Number(process.env.PORT || 3005);
const NODE_ENV = process.env.NODE_ENV || 'development';
const GATEWAY_ORIGIN = process.env.GATEWAY_ORIGIN || 'https://gatekeeper-gateway.duckdns.org';

app.disable('x-powered-by');

/* -------------------------------------------------------------------------- */
/* CORS                                                                       */
/* -------------------------------------------------------------------------- */

const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

const defaultOrigins = [
  'http://localhost:4200',
  'http://127.0.0.1:4200',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  GATEWAY_ORIGIN,
];

const allowVercelPreviews = process.env.ALLOW_VERCEL_PREVIEWS !== 'false';

function isAllowedOrigin(origin) {
  if (!origin) {
    return true;
  }
  if (configuredOrigins.includes('*')) {
    return true;
  }
  if ([...defaultOrigins, ...configuredOrigins].includes(origin)) {
    return true;
  }
  if (allowVercelPreviews) {
    try {
      const host = new URL(origin).hostname;
      if (host === 'vercel.app' || host.endsWith('.vercel.app')) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

app.use(
  cors({
    origin(origin, callback) {
      callback(null, isAllowedOrigin(origin));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Accept',
      'Authorization',
      'Idempotency-Key',
      'X-Correlation-ID',
      'X-Demo-Client',
    ],
    exposedHeaders: [
      'X-Correlation-ID',
      'X-Demo-Service',
      'Retry-After',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
    ],
    maxAge: 86400,
  }),
);

/* -------------------------------------------------------------------------- */
/* Body parsing + request metadata                                            */
/* -------------------------------------------------------------------------- */

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(express.text({ type: ['text/*'], limit: '1mb' }));

app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.setHeader('X-Demo-Service', 'music-store-backend');
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    if (NODE_ENV !== 'test') {
      console.log(
        `${new Date().toISOString()} ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms.toFixed(1)}ms)`,
      );
    }
  });
  next();
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const money = (value) => Math.round(value * 100) / 100;

function publicProduct(product) {
  const { stock, ...rest } = product;
  return { ...rest, inStock: stock > 0, stock };
}

function parseItems(body) {
  let raw = body?.items;

  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }

  const merged = new Map();

  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    const quantity = Number(entry?.quantity ?? 1);

    if (!id || !Number.isFinite(quantity) || quantity < 1) {
      return null;
    }

    const product = findProduct(id);
    if (!product) {
      return { error: `Unknown product: ${id}` };
    }

    const current = merged.get(id) || { product, quantity: 0 };
    current.quantity += Math.min(Math.floor(quantity), 20);
    merged.set(id, current);
  }

  return { lines: [...merged.values()] };
}

function quote(lines) {
  const lineItems = lines.map(({ product, quantity }) => ({
    id: product.id,
    name: product.name,
    brand: product.brand,
    image: product.image,
    unitPrice: product.price,
    quantity,
    lineTotal: money(product.price * quantity),
  }));

  const subtotal = money(lineItems.reduce((sum, item) => sum + item.lineTotal, 0));
  const shipping = subtotal >= 500 ? 0 : 25;
  const tax = money(subtotal * 0.0825);
  const total = money(subtotal + shipping + tax);

  return {
    currency: 'USD',
    lineItems,
    subtotal,
    shipping,
    tax,
    total,
    freeShippingThreshold: 500,
  };
}

/* -------------------------------------------------------------------------- */
/* In-memory demo state                                                       */
/* -------------------------------------------------------------------------- */

const orders = [];
const MAX_ORDERS = 100;

/* -------------------------------------------------------------------------- */
/* Store endpoints                                                            */
/* -------------------------------------------------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'music-store-backend',
    version: process.env.APP_VERSION || '1.0.0',
    deployment: process.env.RENDER_GIT_COMMIT?.slice(0, 7) || 'local',
    uptimeSeconds: Math.round(process.uptime()),
    time: new Date().toISOString(),
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    storeName: 'Octave Room',
    currency: 'USD',
    mockPayment: true,
    freeShippingThreshold: 500,
    taxRate: 0.0825,
    gatewayOrigin: GATEWAY_ORIGIN,
  });
});

app.get('/api/products', (req, res) => {
  const { q, category, sort } = req.query;
  let items = [...products];

  if (typeof q === 'string' && q.trim()) {
    const needle = q.trim().toLowerCase();
    items = items.filter((product) =>
      [product.name, product.brand, product.category, product.type, product.description]
        .join(' ')
        .toLowerCase()
        .includes(needle),
    );
  }

  if (typeof category === 'string' && category.trim() && category !== 'All') {
    items = items.filter((product) => product.category === category);
  }

  const sorters = {
    price_asc: (a, b) => a.price - b.price,
    price_desc: (a, b) => b.price - a.price,
    rating: (a, b) => b.rating - a.rating,
    name: (a, b) => a.name.localeCompare(b.name),
    newest: (a, b) => Number(b.featured) - Number(a.featured),
  };

  items.sort(sorters[sort] || sorters.newest);

  const total = items.length;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const page = items.slice(offset, offset + limit).map(publicProduct);

  res.json({
    count: page.length,
    total,
    offset,
    limit,
    items: page,
  });
});

app.get('/api/products/:id', (req, res) => {
  const product = findProduct(req.params.id);

  if (!product) {
    return res.status(404).json({
      error: 'product_not_found',
      message: `No product with id "${req.params.id}"`,
    });
  }

  res.json(publicProduct(product));
});

app.get('/api/categories', (req, res) => {
  const items = categories.map((name) => ({
    name,
    count: products.filter((product) => product.category === name).length,
  }));

  res.json({ count: items.length, items });
});

app.post('/api/cart/quote', (req, res) => {
  const parsed = parseItems(req.body);

  if (!parsed || parsed.error) {
    return res.status(400).json({
      error: 'invalid_items',
      message: parsed?.error || 'Send items as an array of { id, quantity }',
    });
  }

  res.json(quote(parsed.lines));
});

app.post('/api/checkout', (req, res) => {
  const parsed = parseItems(req.body);

  if (!parsed || parsed.error) {
    return res.status(400).json({
      error: 'invalid_items',
      message: parsed?.error || 'Send items as an array of { id, quantity }',
    });
  }

  const customerName = String(req.body?.customerName || req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim();
  const cardNumber = String(req.body?.cardNumber || '').replace(/[\s-]/g, '');
  const expiry = String(req.body?.expiry || '').trim();
  const cvc = String(req.body?.cvc || '').trim();

  const errors = {};
  if (customerName.length < 2) errors.customerName = 'Enter a name';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Enter a valid email';
  if (!/^\d{12,19}$/.test(cardNumber)) errors.cardNumber = 'Enter 12-19 digits';
  if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(expiry)) errors.expiry = 'Use MM/YY';
  if (!/^\d{3,4}$/.test(cvc)) errors.cvc = '3 or 4 digits';

  if (Object.keys(errors).length > 0) {
    return res.status(422).json({
      error: 'validation_failed',
      message: 'Check the highlighted fields',
      fields: errors,
    });
  }

  // Mock processor: a card ending in 0000 always declines.
  if (cardNumber.endsWith('0000')) {
    return res.status(402).json({
      error: 'payment_declined',
      message: 'Mock processor declined this card (numbers ending 0000 always fail)',
    });
  }

  const totals = quote(parsed.lines);
  const now = new Date().toISOString();

  const order = {
    id: `ord_${crypto.randomBytes(5).toString('hex')}`,
    status: 'PAID',
    payment: {
      processor: 'mock',
      brand: cardNumber.startsWith('4') ? 'Visa' : cardNumber.startsWith('5') ? 'Mastercard' : 'Card',
      last4: cardNumber.slice(-4),
      authorization: `mock_${crypto.randomBytes(6).toString('hex')}`,
    },
    customer: { name: customerName, email },
    shipping: {
      line1: String(req.body?.line1 || '').trim(),
      city: String(req.body?.city || '').trim(),
      postcode: String(req.body?.postcode || '').trim(),
      country: String(req.body?.country || 'US').trim(),
    },
    items: totals.lineItems,
    subtotal: totals.subtotal,
    shippingCost: totals.shipping,
    tax: totals.tax,
    total: totals.total,
    currency: 'USD',
    createdAt: now,
  };

  orders.unshift(order);
  if (orders.length > MAX_ORDERS) {
    orders.length = MAX_ORDERS;
  }

  res.status(201).json({ order });
});

app.get('/api/orders', (req, res) => {
  res.json({
    count: Math.min(orders.length, 20),
    items: orders.slice(0, 20),
  });
});

app.get('/api/orders/:id', (req, res) => {
  const order = orders.find((candidate) => candidate.id === req.params.id);

  if (!order) {
    return res.status(404).json({
      error: 'order_not_found',
      message:
        'This in-memory order is gone. The backend keeps orders only until it restarts.',
    });
  }

  res.json({ order });
});

/* -------------------------------------------------------------------------- */
/* Gateway lab endpoints                                                      */
/* -------------------------------------------------------------------------- */

function requestSnapshot(req) {
  return {
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    remoteAddress: req.socket?.remoteAddress,
    forwardedFor: req.get('x-forwarded-for') || null,
    realIp: req.get('x-real-ip') || null,
    correlationId: req.get('x-correlation-id') || null,
    headers: req.headers,
    query: req.query,
  };
}

app.get('/api/lab/ping', (req, res) => {
  res.json({
    pong: true,
    at: new Date().toISOString(),
    snapshot: requestSnapshot(req),
  });
});

app.get('/api/lab/headers', (req, res) => {
  res.json(requestSnapshot(req));
});

app.get('/api/lab/correlation', (req, res) => {
  res.json({
    receivedCorrelationId: req.get('x-correlation-id') || null,
    hint: 'The gateway accepts or generates X-Correlation-ID and returns it on the response.',
  });
});

app.get('/api/lab/delay', async (req, res) => {
  const requested = Number(req.query.ms);
  const ms = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), 15000) : 2000;

  await new Promise((resolve) => setTimeout(resolve, ms));

  res.json({
    delayedMs: ms,
    finishedAt: new Date().toISOString(),
    note: 'Set a route timeout lower than this delay to see a gateway 504.',
  });
});

app.get('/api/lab/status/:code', (req, res) => {
  const code = Number(req.params.code);
  const status = Number.isInteger(code) && code >= 100 && code <= 599 ? code : 400;

  res.status(status).json({
    requestedStatus: status,
    method: req.method,
    note: 'The gateway should pass the upstream status through.',
  });
});

app.get('/api/lab/boom', (req, res) => {
  res.status(500).json({
    error: 'deliberate_backend_failure',
    message: 'This endpoint always fails so you can test 5xx pass-through.',
  });
});

app.get('/api/lab/methods', (req, res) => {
  res.json({
    allowedHere: 'GET',
    note: 'Configure this route for GET only, then POST to it to test a gateway 405 + Allow header.',
  });
});

app.all('/api/lab/echo', (req, res) => {
  res.json({
    ...requestSnapshot(req),
    contentType: req.get('content-type') || null,
    body: req.body ?? null,
    rawBodyLength: req.get('content-length') || 0,
  });
});

app.all('/api/lab/resource/:id', (req, res) => {
  res.json({
    resourceId: req.params.id,
    method: req.method,
    body: req.body ?? null,
    note: 'DELETE and PATCH trigger a browser preflight, so test these with curl through the gateway.',
  });
});

app.get('/api/lab/payload', (req, res) => {
  const kb = Math.min(Math.max(Number(req.query.kb) || 64, 1), 2048);
  const body = 'x'.repeat(kb * 1024);

  res.type('text/plain').send(body);
});

app.post('/api/lab/upload', (req, res) => {
  const declared = Number(req.get('content-length') || 0);
  const actual = Buffer.byteLength(JSON.stringify(req.body ?? {}), 'utf8');

  res.json({
    receivedBytes: actual,
    declaredBytes: declared,
    limit: '1048576 bytes (1 MiB) at the gateway',
    note: 'Send more than 1 MiB to this route to see the gateway return 413.',
  });
});

app.get('/api/lab/rate-probe', (req, res) => {
  res.json({
    at: new Date().toISOString(),
    tag: req.query.tag || 'probe',
    note: 'Set a low requestsPerMinute on the route, then fire this repeatedly.',
  });
});

/* -------------------------------------------------------------------------- */
/* Fallbacks + error handling                                                 */
/* -------------------------------------------------------------------------- */

app.use('/api', (req, res) => {
  res.status(404).json({
    error: 'not_found',
    message: `No backend route for ${req.method} ${req.originalUrl}`,
  });
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (error?.type === 'entity.too.large') {
    return res.status(413).json({
      error: 'payload_too_large',
      message: 'The backend also caps bodies at 1 MiB.',
    });
  }

  console.error(error);
  res.status(500).json({
    error: 'internal_error',
    message: 'Unexpected backend error',
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`music-store-backend listening on port ${PORT} (${NODE_ENV})`);
  console.log(`allowed CORS origins: ${[...defaultOrigins, ...configuredOrigins].join(', ')}`);
  console.log(`vercel preview origins: ${allowVercelPreviews ? 'allowed' : 'blocked'}`);
});
