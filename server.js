"use strict";

require("dotenv").config();

const path = require("path");
const express = require("express");
const helmet = require("helmet");
const { Pool } = require("pg");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const CURRENCY = (process.env.CURRENCY || "CAD").toUpperCase();
const PAYPAL_MODE = (process.env.PAYPAL_MODE || "sandbox").toLowerCase();
const PAYPAL_BASE = PAYPAL_MODE === "live"
  ? "https://api-m.paypal.com"
  : "https://api-m.sandbox.paypal.com";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required.");
  process.exit(1);
}
if (!["sandbox", "live"].includes(PAYPAL_MODE)) {
  console.error("PAYPAL_MODE must be either sandbox or live.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: false }
    : undefined,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

app.disable("x-powered-by");
app.use(helmet({
  // PayPal's hosted SDK is loaded by the shop page.
  contentSecurityPolicy: false
}));
app.use(express.json({ limit: "30kb" }));

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
      stock INTEGER NOT NULL CHECK (stock >= 0),
      image TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS shop_orders (
      id UUID PRIMARY KEY,
      paypal_order_id TEXT UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
      currency TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      completed_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS shop_order_items (
      order_id UUID NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
      PRIMARY KEY (order_id, product_id)
    );

    CREATE INDEX IF NOT EXISTS shop_orders_pending_expiry
      ON shop_orders (expires_at) WHERE status = 'pending';
  `);

  // Seed the product from the supplied index.html. Existing stock is never overwritten.
  await pool.query(`
    INSERT INTO products (id, name, description, price_cents, stock, image)
    VALUES ('001', 'Chansey', 'Pokémon', 25000, 1, '20261030_101846.jpg')
    ON CONFLICT (id) DO NOTHING
  `);
}

async function paypalAccessToken() {
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("PayPal is not configured. Add PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET in Render.");
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const response = await fetch(`${PAYPAL_BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: "grant_type=client_credentials"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    console.error("PayPal token error:", data);
    throw new Error("Could not authenticate with PayPal. Check your PayPal credentials and mode.");
  }
  return data.access_token;
}

async function paypalRequest(endpoint, method, body) {
  const token = await paypalAccessToken();
  const response = await fetch(`${PAYPAL_BASE}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("PayPal API error:", response.status, data);
    const error = new Error(data.message || "PayPal request failed.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 30) {
    throw new Error("Your cart is empty or invalid.");
  }

  const quantities = new Map();
  for (const item of items) {
    const id = String(item && item.id || "");
    const quantity = Number(item && item.quantity);
    if (!id || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new Error("The cart contains an invalid product quantity.");
    }
    quantities.set(id, (quantities.get(id) || 0) + quantity);
  }
  return [...quantities.entries()].map(([id, quantity]) => ({ id, quantity }));
}

async function getInventory() {
  const result = await pool.query(
    "SELECT id, name, description, price_cents, stock, image FROM products ORDER BY name"
  );
  return result.rows.map(row => ({
    id: row.id,
    name: row.name,
    description: row.description,
    price: row.price_cents / 100,
    stock: row.stock,
    image: row.image
  }));
}

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.status(200).send("OK");
  } catch {
    res.status(503).send("Database unavailable");
  }
});

app.get("/api/config", (_req, res) => {
  res.json({
    paypalClientId: process.env.PAYPAL_CLIENT_ID || "",
    currency: CURRENCY
  });
});

app.get("/api/products", async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getInventory());
  } catch (error) {
    next(error);
  }
});

app.post("/api/create-paypal-order", async (req, res, next) => {
  const client = await pool.connect();
  let localOrderId;
  try {
    const items = normalizeItems(req.body.items);
    await client.query("BEGIN");

    // Lock product rows and reserve stock before creating a PayPal order.
    const ids = items.map(item => item.id);
    const productResult = await client.query(
      "SELECT id, name, price_cents, stock FROM products WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE",
      [ids]
    );
    if (productResult.rows.length !== items.length) {
      throw new Error("One or more products are no longer available.");
    }

    const products = new Map(productResult.rows.map(row => [row.id, row]));
    let totalCents = 0;
    const orderItems = [];

    for (const item of items) {
      const product = products.get(item.id);
      const reservedResult = await client.query(
        `SELECT COALESCE(SUM(i.quantity), 0)::int AS reserved
         FROM shop_order_items i
         JOIN shop_orders o ON o.id = i.order_id
         WHERE i.product_id = $1 AND o.status = 'pending' AND o.expires_at > NOW()`,
        [item.id]
      );
      const reserved = reservedResult.rows[0].reserved;
      if (product.stock - reserved < item.quantity) {
        throw new Error(`${product.name} does not have enough stock available.`);
      }

      totalCents += product.price_cents * item.quantity;
      orderItems.push({
        id: item.id,
        quantity: item.quantity,
        unitPriceCents: product.price_cents,
        name: product.name
      });
    }

    localOrderId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
    await client.query(
      `INSERT INTO shop_orders (id, status, currency, amount_cents, expires_at)
       VALUES ($1, 'pending', $2, $3, $4)`,
      [localOrderId, CURRENCY, totalCents, expiresAt]
    );

    for (const item of orderItems) {
      await client.query(
        `INSERT INTO shop_order_items (order_id, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4)`,
        [localOrderId, item.id, item.quantity, item.unitPriceCents]
      );
    }

    await client.query("COMMIT");

    const paypalOrder = await paypalRequest("/v2/checkout/orders", "POST", {
      intent: "CAPTURE",
      purchase_units: [{
        reference_id: localOrderId,
        amount: {
          currency_code: CURRENCY,
          value: (totalCents / 100).toFixed(2),
          breakdown: {
            item_total: {
              currency_code: CURRENCY,
              value: (totalCents / 100).toFixed(2)
            }
          }
        },
        items: orderItems.map(item => ({
          name: item.name.slice(0, 127),
          quantity: String(item.quantity),
          unit_amount: {
            currency_code: CURRENCY,
            value: (item.unitPriceCents / 100).toFixed(2)
          },
          category: "PHYSICAL_GOODS"
        }))
      }]
    });

    await pool.query(
      "UPDATE shop_orders SET paypal_order_id = $1 WHERE id = $2",
      [paypalOrder.id, localOrderId]
    );

    res.json({ id: paypalOrder.id });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (localOrderId) {
      await pool.query(
        "UPDATE shop_orders SET status = 'failed' WHERE id = $1 AND status = 'pending'",
        [localOrderId]
      ).catch(() => {});
    }
    next(error);
  } finally {
    client.release();
  }
});

app.post("/api/capture-paypal-order", async (req, res, next) => {
  const paypalOrderId = String(req.body.orderID || "");
  if (!paypalOrderId || paypalOrderId.length > 100) {
    return res.status(400).json({ message: "A valid PayPal order ID is required." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lookup = await client.query(
      "SELECT * FROM shop_orders WHERE paypal_order_id = $1 FOR UPDATE",
      [paypalOrderId]
    );
    if (!lookup.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "This order was not created by this shop." });
    }

    const order = lookup.rows[0];
    if (order.status === "completed") {
      await client.query("COMMIT");
      return res.json({ status: "COMPLETED", inventory: await getInventory() });
    }
    if (order.status !== "pending" || new Date(order.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "This checkout reservation expired. Please refresh your cart and try again." });
    }

    const itemResult = await client.query(
      "SELECT product_id, quantity FROM shop_order_items WHERE order_id = $1 ORDER BY product_id",
      [order.id]
    );

    // Lock product rows while the payment is captured so an expired reservation
    // cannot be replaced by another checkout during the capture operation.
    for (const item of itemResult.rows) {
      const product = await client.query(
        "SELECT id, stock FROM products WHERE id = $1 FOR UPDATE",
        [item.product_id]
      );
      if (!product.rowCount || product.rows[0].stock < item.quantity) {
        throw new Error("There is not enough inventory to complete this order. Contact the shop before placing another order.");
      }
    }

    let capture;
    try {
      capture = await paypalRequest(
        `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`,
        "POST",
        {}
      );
    } catch (captureError) {
      // If a previous request reached PayPal but the connection failed before
      // our database commit, inspect the PayPal order before deciding it failed.
      const existing = await paypalRequest(
        `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
        "GET"
      ).catch(() => null);
      if (existing && existing.status === "COMPLETED") capture = existing;
      else throw captureError;
    }

    if (capture.status !== "COMPLETED") {
      throw new Error("PayPal has not confirmed this payment.");
    }

    const unit = (capture.purchase_units || [])[0];
    const capturedAmount = unit && unit.payments && unit.payments.captures &&
      unit.payments.captures[0] && unit.payments.captures[0].amount;
    if (!capturedAmount ||
        capturedAmount.currency_code !== order.currency ||
        Math.round(Number(capturedAmount.value) * 100) !== order.amount_cents) {
      throw new Error("The captured payment amount did not match this order.");
    }

    for (const item of itemResult.rows) {
      const update = await client.query(
        `UPDATE products SET stock = stock - $1
         WHERE id = $2 AND stock >= $1
         RETURNING id`,
        [item.quantity, item.product_id]
      );
      if (!update.rowCount) {
        throw new Error("Inventory changed before the order could be finalized. Contact the shop before placing another order.");
      }
    }

    await client.query(
      "UPDATE shop_orders SET status = 'completed', completed_at = NOW() WHERE id = $1",
      [order.id]
    );
    await client.query("COMMIT");
    res.json({ status: "COMPLETED", inventory: await getInventory() });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// Serve the shop from the same origin as its API.
app.use(express.static(path.join(__dirname, "public"), {
  etag: false,
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));
app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use((error, _req, res, _next) => {
  console.error(error);
  const status = Number.isInteger(error.status) ? error.status : 500;
  res.status(status >= 400 && status < 600 ? status : 500).json({
    message: error.message || "Something went wrong. Please try again."
  });
});

initializeDatabase()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Shop listening on port ${PORT}`);
      console.log(`PayPal mode: ${PAYPAL_MODE}`);
    });
  })
  .catch(error => {
    console.error("Database initialization failed:", error);
    process.exit(1);
  });
