# Location-Based Inventory Reservation

A submission-ready NestJS backend for reserving product inventory from warehouse locations without overselling stock. The service stores inventory per product and location, chooses exactly one fulfillment location per checkout based on delivery proximity rules, and handles payment success, failure, abandonment, and abandonment expiry using PostgreSQL transactions.

## Project Overview

This project implements a location-aware inventory reservation API using Node.js, TypeScript, NestJS, PostgreSQL, and Docker. A checkout reserves stock before payment succeeds. The reservation is always taken from one active location that can fulfill the full requested quantity.

The repository also includes:
- a deterministic automated integration test suite
- Docker and Render deployment configuration
- a small browser playground in `frontend/index.html`

## Architecture

The application is organized as a modular NestJS service:
- `ProductsModule`: create and fetch products, query aggregated availability
- `LocationsModule`: create and fetch warehouse locations
- `InventoryModule`: upsert inventory per product/location and query location inventory
- `CheckoutsModule`: reserve stock, enforce idempotency, handle payment state transitions, and expire abandoned checkouts
- `DatabaseModule`: shared PostgreSQL connection and transaction helper

All business-critical reservation logic is executed inside PostgreSQL transactions.

## Tech Stack

- Node.js
- TypeScript
- NestJS
- PostgreSQL
- Docker
- Jest

## Folder Structure

```text
src/
  common/
    database.module.ts
    database.service.ts
    http-error.ts
  modules/
    checkouts/
    inventory/
    locations/
    products/
  app.module.ts
  health.controller.ts
  main.ts
db/
  001_init.sql
  002_seed.sql
test/
  checkouts.e2e-spec.ts
frontend/
  index.html
Dockerfile
docker-compose.yml
render.yaml
README.md
```

## Business Rules

- A checkout must reserve stock before payment succeeds.
- Available stock is calculated as `stock - reserved`.
- A checkout must reserve its full quantity from one location.
- Reservations are never split across multiple warehouses.
- Only active locations are eligible for checkout selection.
- If no active location can fulfill the entire quantity, checkout creation is rejected.
- Within the same selection tier, the lower `priority` value wins.
- Selection is deterministic even when priorities tie.
- Reusing the same idempotency key with the same payload returns the original checkout.
- Reusing the same idempotency key with a different payload returns `IDEMPOTENCY_PAYLOAD_MISMATCH`.

## Inventory Model

Each inventory row is unique per `(product_id, location_id)`.

Fields:
- `stock`: physical units currently held at that location
- `reserved`: units currently held by active or abandoned-not-yet-expired checkouts
- `sold`: units finalized by successful payment
- `available`: computed as `stock - reserved`

Example:
- `stock = 10`
- `reserved = 3`
- `sold = 2`
- `available = 7`

On payment success:
- `stock` decreases by checkout quantity
- `reserved` decreases by checkout quantity
- `sold` increases by checkout quantity
- `available` remains mathematically correct

## Checkout Lifecycle

```text
RESERVED
  -> PAID

RESERVED
  -> FAILED

RESERVED
  -> ABANDONED
  -> EXPIRED
```

Rules:
- `FAILED` releases the reservation immediately.
- `ABANDONED` keeps the reservation until expiry.
- `EXPIRED` is created by `POST /checkouts/expire` or by attempting payment after the retry window has elapsed.
- Invalid repeat transitions return `INVALID_CHECKOUT_STATE`.

## Location Selection Algorithm

Each checkout ranks eligible inventory rows using these exact tiers:
- matching service zone or delivery pincode
- same city
- same state
- any active location

Within the same tier:
- lower `priority` wins
- ties are broken by `location_id` for deterministic behavior

A location is considered eligible only if:
- it is active
- it has `available >= requested quantity`

## Idempotency Strategy

The checkout service computes a SHA-256 hash of the idempotent payload:
- `productId`
- `quantity`
- `deliveryPincode`
- `city`
- `state`

Behavior:
- same key + same payload: returns the existing checkout, does not reserve twice
- same key + different payload: returns `409` with `IDEMPOTENCY_PAYLOAD_MISMATCH`

Database enforcement:
- `checkouts.idempotency_key` has a unique constraint
- checkout creation runs inside a transaction
- concurrent retries are protected by row locking and the unique constraint fallback path

## Concurrency Strategy

Overselling prevention is enforced by PostgreSQL, not only by in-memory checks.

Reservation flow:
1. Start a transaction.
2. Lock any existing checkout row for the same idempotency key with `FOR UPDATE`.
3. Lock all active inventory rows for the product in deterministic order using `FOR UPDATE OF i`.
4. Choose the best eligible location from the locked rows.
5. Reserve inventory with an atomic conditional `UPDATE ... WHERE stock - reserved >= quantity`.
6. Insert the checkout row and commit.

This guarantees:
- no partial reservation
- no double reservation for the same idempotent request
- concurrent requests cannot reserve more than the available stock

The test suite verifies the classic race case where inventory of `5` receives `10` simultaneous checkout requests of quantity `1`, and only `5` succeed.

## API Endpoints

### `GET /health`

Response:
```json
{ "status": "ok" }
```

### `POST /products`

Request:
```json
{ "name": "Demo Sneakers" }
```

Response `201`:
```json
{
  "id": "...",
  "name": "Demo Sneakers",
  "created_at": "2026-08-12T00:00:00.000Z"
}
```

Errors:
- `400 VALIDATION_ERROR`

### `GET /products/:id`

Response `200`:
```json
{
  "id": "...",
  "name": "Demo Sneakers",
  "created_at": "2026-08-12T00:00:00.000Z"
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`

### `GET /products/:id/availability`

Response `200`:
```json
{
  "productId": "...",
  "stock": 30,
  "reserved": 5,
  "sold": 4,
  "available": 25
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`

### `POST /locations`

Request:
```json
{
  "name": "Bangalore Central",
  "city": "Bangalore",
  "state": "Karnataka",
  "priority": 1,
  "servicePincodes": ["560001", "560002"],
  "active": true
}
```

Response `201`:
```json
{
  "id": "...",
  "name": "Bangalore Central",
  "city": "Bangalore",
  "state": "Karnataka",
  "priority": 1,
  "service_pincodes": ["560001", "560002"],
  "active": true,
  "created_at": "2026-08-12T00:00:00.000Z"
}
```

Errors:
- `400 VALIDATION_ERROR`

### `GET /locations/:id`

Response `200`:
```json
{
  "id": "...",
  "name": "Bangalore Central",
  "city": "Bangalore",
  "state": "Karnataka",
  "priority": 1,
  "service_pincodes": ["560001", "560002"],
  "active": true,
  "created_at": "2026-08-12T00:00:00.000Z"
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`

### `POST /inventory`

Request:
```json
{
  "productId": "...",
  "locationId": "...",
  "stock": 10
}
```

Response `201`:
```json
{
  "product_id": "...",
  "location_id": "...",
  "stock": 10,
  "reserved": 0,
  "sold": 0,
  "available": 10
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`
- `409 STOCK_BELOW_COMMITTED`

### `GET /inventory/locations/:locationId`

Response `200`:
```json
{
  "locationId": "...",
  "items": [
    {
      "productId": "...",
      "productName": "Demo Sneakers",
      "stock": 10,
      "reserved": 2,
      "sold": 1,
      "available": 8
    }
  ]
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`

### `POST /checkouts`

Request:
```json
{
  "productId": "...",
  "quantity": 2,
  "deliveryPincode": "560001",
  "city": "Bangalore",
  "state": "Karnataka",
  "idempotencyKey": "checkout-demo-1"
}
```

Response `201`:
```json
{
  "id": "...",
  "product_id": "...",
  "quantity": 2,
  "delivery_pincode": "560001",
  "city": "Bangalore",
  "state": "Karnataka",
  "location_id": "...",
  "status": "RESERVED",
  "idempotency_key": "checkout-demo-1",
  "payload_hash": "...",
  "expires_at": "2026-08-12T00:15:00.000Z",
  "created_at": "2026-08-12T00:00:00.000Z",
  "updated_at": "2026-08-12T00:00:00.000Z"
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`
- `409 INSUFFICIENT_INVENTORY`
- `409 IDEMPOTENCY_PAYLOAD_MISMATCH`
- `409 INVENTORY_CHANGED`

### `GET /checkouts/:id`

Response `200`:
```json
{
  "id": "...",
  "product_id": "...",
  "quantity": 2,
  "delivery_pincode": "560001",
  "city": "Bangalore",
  "state": "Karnataka",
  "location_id": "...",
  "status": "RESERVED",
  "productName": "Demo Sneakers",
  "locationName": "Bangalore Central"
}
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`

### `POST /checkouts/:id/payment/success`

Response `200`:
```json
{ "status": "PAID" }
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`
- `409 INVALID_CHECKOUT_STATE`
- `409 CHECKOUT_EXPIRED`
- `409 RESERVATION_INCONSISTENT`

### `POST /checkouts/:id/payment/failed`

Response `200`:
```json
{ "status": "FAILED" }
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`
- `409 INVALID_CHECKOUT_STATE`
- `409 CHECKOUT_EXPIRED`
- `409 RESERVATION_INCONSISTENT`

### `POST /checkouts/:id/payment/abandoned`

Response `200`:
```json
{ "status": "ABANDONED" }
```

Errors:
- `400 VALIDATION_ERROR`
- `404 NOT_FOUND`
- `409 INVALID_CHECKOUT_STATE`

### `POST /checkouts/expire`

Response `200`:
```json
{
  "expired": 1,
  "items": [
    {
      "id": "...",
      "status": "EXPIRED"
    }
  ]
}
```

## Error Response Shape

Business errors use a structured shape like:

```json
{
  "statusCode": 409,
  "code": "INSUFFICIENT_INVENTORY",
  "message": "No active location can fulfill the requested quantity"
}
```

Validation errors return:

```json
{
  "statusCode": 400,
  "code": "VALIDATION_ERROR",
  "message": "Request validation failed",
  "errors": [
    {
      "field": "quantity",
      "constraints": {
        "min": "quantity must not be less than 1"
      }
    }
  ]
}
```

## Local Setup

### Prerequisites

- Node.js 22+
- Docker Desktop
- npm

### Install dependencies

```bash
npm install
```

### Start PostgreSQL with Docker

```bash
docker compose up -d db
```

The compose file uses a named volume (`postgres_data`) so data survives normal `docker compose down` runs.

### Run the API locally

```bash
npm run start:dev
```

Or build and start production output:

```bash
npm run build
npm run start:prod
```

### Run tests

```bash
npm test
```

## Docker Setup

### Start everything

```bash
docker compose up --build -d
```

### Check health

```bash
curl http://localhost:3000/health
```

### Stop containers but keep database data

```bash
docker compose down
```

### Remove containers and database volume intentionally

```bash
docker compose down -v
```

## Environment Variables

Create a `.env` from `.env.example`.

Variables:
- `DATABASE_URL`: PostgreSQL connection string used by NestJS
- `PORT`: API port
- `RETRY_WINDOW_MINUTES`: abandonment retry window
- `POSTGRES_DB`: Docker Compose database name
- `POSTGRES_USER`: Docker Compose database user
- `POSTGRES_PASSWORD`: Docker Compose database password
- `POSTGRES_PORT`: local PostgreSQL port mapping

Example:

```env
PORT=3000
DATABASE_URL=postgresql://postgres:your_local_password@localhost:5432/inventory
RETRY_WINDOW_MINUTES=15
POSTGRES_DB=inventory
POSTGRES_USER=postgres
POSTGRES_PASSWORD=your_local_password

POSTGRES_PORT=5432
```

## Example API Workflow

### 1. Create a product

```bash
curl -X POST http://localhost:3000/products \
  -H "Content-Type: application/json" \
  -d '{"name":"Demo Sneakers"}'
```

### 2. Create a location

```bash
curl -X POST http://localhost:3000/locations \
  -H "Content-Type: application/json" \
  -d '{
    "name":"Bangalore Central",
    "city":"Bangalore",
    "state":"Karnataka",
    "priority":1,
    "servicePincodes":["560001"],
    "active":true
  }'
```

### 3. Add inventory

```bash
curl -X POST http://localhost:3000/inventory \
  -H "Content-Type: application/json" \
  -d '{
    "productId":"<PRODUCT_ID>",
    "locationId":"<LOCATION_ID>",
    "stock":10
  }'
```

### 4. Start checkout

```bash
curl -X POST http://localhost:3000/checkouts \
  -H "Content-Type: application/json" \
  -d '{
    "productId":"<PRODUCT_ID>",
    "quantity":2,
    "deliveryPincode":"560001",
    "city":"Bangalore",
    "state":"Karnataka",
    "idempotencyKey":"checkout-demo-1"
  }'
```

### 5. Mark payment result

Success:
```bash
curl -X POST http://localhost:3000/checkouts/<CHECKOUT_ID>/payment/success
```

Failed:
```bash
curl -X POST http://localhost:3000/checkouts/<CHECKOUT_ID>/payment/failed
```

Abandoned:
```bash
curl -X POST http://localhost:3000/checkouts/<CHECKOUT_ID>/payment/abandoned
```

Expire abandoned checkouts:
```bash
curl -X POST http://localhost:3000/checkouts/expire
```

### 6. Query availability

```bash
curl http://localhost:3000/products/<PRODUCT_ID>/availability
curl http://localhost:3000/inventory/locations/<LOCATION_ID>
```

## Testing Instructions

The automated suite lives in `test/checkouts.e2e-spec.ts` and covers:
- reservation and availability math
- payment success, failure, abandonment, and expiry
- pincode, city, state, and any-location fallback
- deterministic priority behavior
- insufficient inventory and inactive location handling
- idempotency retry and idempotency payload mismatch
- concurrent requests and concurrent idempotent retries
- invalid state transitions
- validation and missing-resource scenarios

Run:

```bash
npm test
```

Note: the tests expect PostgreSQL to be available at `DATABASE_URL`. By default that is `postgresql://postgres:your_local_password@localhost:5432/inventory`.

## Deployment Instructions

### Render-ready setup

This repository includes:
- `Dockerfile`
- `docker-compose.yml` for local development
- `render.yaml` for Render service metadata

### Manual Render deployment

1. Push this repository to GitHub.
2. Create a new PostgreSQL database in Render.
3. Create a new Web Service from the repository.
4. Choose Docker runtime.
5. Set environment variables:
   - `DATABASE_URL` = Render Postgres internal or external connection string
   - `PORT` = `3000`
   - `RETRY_WINDOW_MINUTES` = `15`
6. Set health check path to `/health`.
7. Deploy.

### Live Deployment URL

Live API:
`<RENDER_URL_HERE>`

Health:
`<RENDER_URL_HERE>/health`

A live Render URL is intentionally left as a placeholder because deployment was not performed in this environment.

## Frontend Playground

Open `frontend/index.html` in a browser served from the same origin as the API or through a simple static file server. It supports:
- create product
- create location
- add inventory
- start checkout
- mark success, failed, or abandoned
- expire abandoned checkouts
- view product availability
- view location inventory

## Final Verification Checklist

Verified in this workspace:
- source code and SQL schema inspected
- automated tests added and test discovery fixed
- project builds with `npm run build`

Needs credentials or local services to complete fully if not already available:
- GitHub repository creation and push
- public Render deployment
- public live health URL
