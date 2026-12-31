# SC Shop — Render deployment

This project turns the supplied shop page into a full-stack Render application. The browser never decides the price or changes stock. The Express server reads prices and inventory from PostgreSQL, creates PayPal orders, verifies completed captures, and deducts stock in the database.

## Included

- `public/index.html` — shop page based on the supplied `index.html`
- `server.js` — Express API, PayPal REST integration, PostgreSQL inventory
- `render.yaml` — Render Blueprint web service
- `package.json` — Node.js dependencies and start command

## 1. Put the files in your GitHub repository

Copy the contents of this folder into the root of `kylegoertzen242/Sc` (keep `public/index.html` inside the `public` folder), then commit and push to GitHub.

The old GitHub Pages site will not run the backend. Use the new Render URL as the live shop after deployment.

## 2. Create a Render PostgreSQL database

1. Open https://dashboard.render.com/
2. Choose **New + → PostgreSQL**.
3. Create a database in the same region as your web service.
4. When it is ready, copy its **Internal Database URL**.

Render's database connection instructions: https://render.com/docs/postgresql-creating-connecting

## 3. Deploy the web service

1. In Render, choose **New + → Blueprint** and connect the GitHub repository.
2. Render reads `render.yaml` and creates the `sc-shop` web service.
3. Open the web service's **Environment** page.
4. Set `DATABASE_URL` to the Internal Database URL copied from your Render PostgreSQL database.
5. Set `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` from your PayPal Developer Dashboard REST app.
6. Leave `PAYPAL_MODE=sandbox` while testing.
7. Save changes and redeploy if Render does not automatically redeploy.

The service uses `npm install` to build and `npm start` to run. The health-check URL is `/health`.

Render deployment guide: https://render.com/docs/your-first-deploy

## 4. Test PayPal safely

- Use PayPal **Sandbox** REST app credentials and sandbox buyer accounts first.
- Make a test purchase and confirm that the product's stock decreases by the purchased quantity.
- Refresh the page and open it in another browser/device; the updated stock comes from PostgreSQL.
- Test a cancelled checkout; stock is only temporarily reserved and the reservation expires after 15 minutes.
- Only switch `PAYPAL_MODE` to `live` and enter Live REST app credentials when you are ready to accept real payments.

Never put `PAYPAL_CLIENT_SECRET` in `index.html`, GitHub, or any browser code. It belongs only in Render's environment variables.

## 5. Product image

The supplied HTML referenced `20261030_101846.jpg`, but that image was not included in the uploaded text file. Put that image in `public/20261030_101846.jpg` (or change the product's `image` field in the database) if you want the product photo to display.

## Inventory changes

The first startup seeds Chansey at CAD $250.00 with stock 1, but only if product `001` does not already exist. Existing inventory is never overwritten on restart.

To change stock manually, use the SQL console for your Render database:

```sql
UPDATE products SET stock = 5 WHERE id = '001';
```

To add another product:

```sql
INSERT INTO products (id, name, description, price_cents, stock, image)
VALUES ('002', 'Product name', 'Description', 1999, 3, 'product-image.jpg');
```

`price_cents` is in cents: `1999` means CAD $19.99.

## Important operational notes

- A pending checkout reserves the requested quantity for up to 15 minutes so two shoppers cannot both check out the last item.
- Stock is deducted only after the server receives and verifies a completed PayPal capture.
- A repeated successful capture request does not deduct stock a second time.
- The API derives prices and quantities from the database, not from browser-submitted totals.
- This is a practical starter shop. Before a high-volume launch, add PayPal webhooks, order emails, customer/order history, admin authentication for inventory edits, and monitoring.
