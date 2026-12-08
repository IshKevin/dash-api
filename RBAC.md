# Role-Based Access Control (RBAC)

This is the authoritative reference for how access control works across the API. Swagger (`/api-docs`) documents each endpoint's shape; this document explains the *model* behind who can call what — the four roles, how ownership-scoping works, and the handful of deliberate exceptions to the general rules.

If this document and the code ever disagree, the code wins — but that should be treated as a bug in this document (or a regression), and reported.

## Roles

Every `User` has exactly one role: `admin`, `agent`, `farmer`, `shop_manager`. There is no sub-role or permission-flag system — access control is role + ownership only.

| Role | Who they are | Broad shape of their access |
|---|---|---|
| `admin` | Platform staff | Full access everywhere; the only role that bypasses ownership checks |
| `agent` | Field agronomists/advisors ("VBA") | Manage service requests, farms, trees/diseases, forecasts, training content — **only for farmers inside the area an admin assigned them** (see "VBA territory" below); additionally scoped to *assigned* records where an assignment concept exists (their own visits, their assigned service requests) |
| `farmer` | Registered growers | Read/write only their own farm, service requests, documents, tree/disease records |
| `shop_manager` | Runs one input-supply shop | Read/write only their own shop's products, customers, orders, and wallet |

## Enforcement mechanism

Defined in `src/middleware/auth.ts`:

- **`authenticate`** — verifies the JWT, loads the user, rejects if the account isn't `active`. Attaches `req.user = {id, email, role, status}`.
- **`authorize(...roles)`** — must run after `authenticate`; 403s unless `req.user.role` is in the allowed list.
- **`adminOnly`** — equivalent to `authorize('admin')`. Both forms exist in the codebase; prefer `authorize('admin')` for new code (see "Legacy middleware" below).
- **Inline ownership checks** — for any resource with a natural owner (a farm's farmer, a shop's manager, a service request's assigned agent), the route handler does an explicit check *after* `authorize()`, e.g.:
  ```ts
  if (req.user?.role === 'farmer' && farm.farmer_id !== req.user.id) {
    sendError(res, 'Access denied', 403);
  }
  ```
  `admin` always skips these checks. This is deliberately inline per-route rather than a generic middleware, because what "ownership" means differs per resource (farmer on a Farm, manager on a Shop, agent on a ServiceRequest/Visit, shop_manager on a Customer/Product via `shop_id`/`supplier_id`).
- **`src/utils/shopScope.ts`**'s `getManagedShopId(req)` — shared helper resolving the `Shop.id` a `shop_manager` manages (via `Shop.manager_id`), used to scope `customers.ts` and `inventory.ts`/`products.ts` queries and writes to that manager's own shop.

### Legacy middleware — do not use

`authenticate`/`authorize`/`adminOnly` are the only auth primitives wired into any live route. Three additional exports in `auth.ts` are **unused by every route file** (only exercised by `test/simpleAuth.test.ts`) and should not be reached for in new code:

- `simpleAuth` — **does not verify the JWT signature at all**, it only checks that a Bearer header is present. A real gap if it were ever wired into a route.
- `simpleAdminOnly` — functionally fine, just redundant with `adminOnly`.
- `requireOwnership` — a generic `resourceId === userId` middleware; superseded everywhere by the inline ownership-check pattern above, which handles the more common case of an *indirect* owner field (`farmer_id`, `manager_id`, `agent_id`) rather than the resource's own `id`.

## Permission matrix by resource

`R`/`W` = read / write access. "Own" means scoped to the caller's own records (see ownership notes below the table).

| Resource | admin | agent | farmer | shop_manager |
|---|---|---|---|---|
| Users (`/api/users`) | R/W all | R own (`/me`), create/list farmers | R/W own (`/me`) | R/W own (`/me`) |
| Auth (`/api/auth`) | — | register/login/profile like any role | register/login/profile | register/login/profile |
| Farms (`/api/farms`) | R/W all | R/W all, assign agents | R/W own | — |
| Service Requests (`/api/service-requests`) | R/W all, approve (pending only)/reject | R/W assigned, claim unassigned (`PUT /:id/claim`) (some types creatable on behalf of a farmer — see note) | create + R/W own | — |
| Documents (`/api/documents`) | R/W all | R/W (owner, or assigned via linked service request); notarize any (see note) | R/W own | — |
| Trees & Diseases (`/api/trees`, `/api/diseases`) | R/W all | R/W all | R own farm's only | — |
| Forecasting (`/api/forecasting`) | R/W all | R/W all | — | — |
| Market prices (`/api/market-prices`) | R/W all, bulk import, delete | R all, create, update own | R | R |
| Harvest lots (`/api/harvest-lots`) | R/W all | R/W all, verify/reject | create on own farm, R/W own, sell/deliver own | — |
| Traceability (`/api/traceability/:code`) | public | public | public | public |
| Farmer surveys (`/api/surveys`) | R/W all, commit imports, delete | R all, preview imports, export | — | — |
| Land / UPI (`/api/land`) | R/W all, verify | R/W all, verify | R/W own farm's land, check UPI (other owners hidden) | — |
| Farm map (`/api/map/farms`) | all farms | all farms | own farms only, no phone numbers | — |
| Public files (`/api/files/public/*`) | public | public | public | public |
| Visits (`/api/visits`) | R/W all | R/W own (assigned) | — | — |
| Reports (`/api/reports`) | R/W all | R/W own (`agent_id`) | — | — |
| Shops (`/api/shops`) | R/W all | — | — | R/W own shop |
| Shop wallet (`/api/shops/:id/wallet*`) | top-up + R history (any shop) | — | — | R own shop's history |
| Products / Inventory (`/api/products`, `/api/inventory`) | R/W all | R public catalog only | R public catalog only | R/W own shop's products |
| Customers (`/api/customers`) | R/W all | — | — | R/W own shop's customers |
| Orders (`/api/orders`) | R/W all | create own | create own | R/W all (staff) |
| Cart / Checkout (`/api/cart`) | own cart | own cart | own cart | own cart |
| Suppliers (`/api/suppliers`) | R/W all, delete, set status | — | — | R + create/update (new ones start `pending_approval`; shop-link suppliers hidden) |
| Transactions (`/api/transactions`) | R/W all | R own (payer/payee) | R own (payer/payee) | R own (payer/payee) |
| Notifications (`/api/notifications`) | R/W all, can create for anyone | R/W own | R/W own | R/W own |
| Profile Access / QR (`/api/profile-access`) | full | farmers in their territory | scan/verify own token (public-by-token, minimal view) | — |
| Membership card (`/api/membership`) | print / renew any farmer's card | print / renew for farmers in their territory | own card (`/me`) | — (`/verify/:token` is public, minimal view) |
| Facilities, Opportunities | full | create/edit (opportunities: own) | read (area-filtered), express interest | read facilities |
| Pending Farmers (`/api/pending-farmers`) | full | list/create (not scoped to creator — see note) | — | — |
| Analytics / Reports (`/api/analytics`) | full | regional/farmers only | — | dashboard/sales/products/orders |
| Smart Farm IoT (`/api/iot`) — see "Smart Farm IoT" below | R/W all | R farms in territory; rules R; alert work orders | R own farm; acknowledge own alerts | — |
| Media (`/api/media`) — see "Media, cameras and security events" | R/W all, reprocess, retention | upload manual/drone media on farms in territory; R non-security media in territory | upload manual media on own farm; R own farm's media (incl. camera footage) | — |
| Cameras / NVRs (`/api/cameras`, `/api/nvrs`) | R/W all | — (403 list, 404 item) | R own farm | — |
| Security events (`/api/security-events`) | R/W all, review | — (403 list, 404 item) | R own farm, review | — |
| Edge API (`/api/edge`) | gateway-signed (Ed25519), no user token | | | |
| Drone operations (`/api/drone`) — see "Drone operations" | R/W all (engineer, dispatcher, pilot) | request missions + R on farms in territory; cancel own early requests | request + R own farm's missions; authorize flight; accept delivery; cancel early | — |
| Settings, Logs, Monitoring | admin only | — | — | — |
| Weather, Geography, Training, Welcome | mostly public/any-authenticated | same | same | same |

## Ownership-scoping notes

- **Farm → Farmer**: every farm-scoped endpoint (`farms.ts`, `weather.ts /farm-conditions`, `trees.ts`, `diseases.ts`) checks `farm.farmer_id === req.user.id` for the `farmer` role.
- **Shop → Shop Manager**: `Shop.manager_id` is unique per shop (one shop per manager). `customers.ts`, `inventory.ts`, and `products.ts` writes resolve the manager's shop via `getManagedShopId()` and scope by `Customer.shop_id` / `Product.supplier_id`.
- **Service Request → Agent**: `ServiceRequest.agent_id` gates agent access on assignment-dependent actions (`start`, `complete-*`, `cancel`). Unassigned requests (`agent_id: null`) are visible to any agent so they can be picked up.
- **Visit / Report → Agent**: same pattern via `FarmVisit.agent_id` / `Report.agent_id`.
- **Self-registration**: `POST /api/auth/register` creates farmers as active; `agent` and `shop_manager` sign-ups are created **inactive** (no token) until an admin activates them, because those roles see other people's data. Admins are notified.
- **Shops own products through a linked supplier row**: every Shop has a Supplier with the same id (`is_shop_supplier`); products/inventory/procurement are scoped to the manager's shop.
- **Order / Cart checkout**: `customer_id` is optional — the buyer's own customer record is found or created from their account; agents may pass `farmer_id` to order on a farmer's behalf (`Order.placed_by` = agent). Legacy note: `Customer` has no `user_id` FK (customers aren't necessarily registered users). `cart.ts /checkout` and `orders.ts POST /` verify the supplied `customer_id`'s `email` matches the requester's own account email for non-staff roles, since there's no direct FK to check against.

## Smart Farm IoT (`/api/iot`)

Until a dedicated IoT-engineer role exists, `admin` performs every write. Reads follow farm access (`accessibleFarm`/`farmWhere` in `src/routes/iot/common.ts`, built on `canAccessFarmer`/`farmerScope`): admins all farms, farmers their own, VBAs farms of farmers in their territory. A farm, gateway, device, calibration list or alert the caller may not see answers **404**, never 403.

| Capability | admin | agent | farmer |
|---|---|---|---|
| Gateways/devices: register, edit, revoke, activate (needs a calibration or `calibration_waived_reason`), replace | ✓ | — | — |
| Overview, devices, gateways, readings, calibration list (`GET /devices/:id/calibrations`) | all | farms in territory | own farm |
| Record a calibration (`POST /devices/:id/calibrations`) | ✓ | — | — |
| Maintenance log: `GET /maintenance` / `POST /maintenance` | R/W | R (territory) | R (own) |
| Alert rules: `GET /rules`, `GET /rules/:id` | all | all-farm rules + farms in territory | — (403) |
| Alert rules: create, edit (new version when active), activate, retire | ✓ | — | — |
| Alerts: `GET /alerts`, `GET /alerts/:id` | all | territory | own farm |
| Acknowledge an alert | ✓ | — (403) | own farm |
| Create a work order from an alert (maintenance `ServiceRequest`) | ✓ | farms in territory | — (403) |

## Media, cameras and security events

Until engineer/dispatcher roles exist, `admin` performs every camera/NVR write. Code: `src/routes/media`, `src/routes/cameras.ts`, `src/routes/securityEvents.ts`, `src/routes/edge.ts`, `src/services/media.ts`.

- **Security footage** (media with `source_type` `camera` or `nvr`), cameras, NVRs and security events: **admin and the farm owner only**. VBAs get 403 on these lists and 404 on single records; other farmers 404.
- **Other media** (`manual`, `drone`): admin, farm owner, and VBAs serving the farm (territory). A media asset the caller may not see answers 404.
- **Uploads**: admin any farm/source; VBA `manual`/`drone` on farms in territory; farmer `manual` on own farm. An upload session is only visible to the user (or gateway) that created it (admins see all user sessions).
- **Playback**: `GET /api/media/:id/url` re-checks visibility and logs to `media_access_log`; the returned `/api/media/stream/:token` link is unauthenticated but HMAC-signed for one asset, variant and user, expires within 5 minutes, and re-checks that the user is still active and may see the asset.
- **Write-only secrets**: camera/NVR `stream_url`, `username`/`password` and pilot `licence_reference` are encrypted (AES-256-GCM, `MEDIA_CREDENTIALS_KEY`) and never returned; responses carry `has_stream_url` / `has_credentials` / `has_licence_reference`.
- **Security event review** (`POST /api/security-events/:id/review`): admin or the farm owner. Detections are *suggested events*, never accusations.
- **Reprocess / retention changes**: admin only, logged in `media_access_log`.
- **Edge API** (`/api/edge/*`): no user token; every request is signed by the farm gateway (Ed25519, same scheme as engine ingest). Revoked gateways and archived farms get 403; a gateway may only act for cameras registered behind it (`camera.gateway_id`).

## Drone operations

`admin` acts as engineer, dispatcher and pilot. Reads of missions follow farm access (admin all, farmer own farms, VBA territory; others 404). Aircraft and pilots: admin only.

| Action | admin | agent | farmer |
|---|---|---|---|
| Request a mission (`POST /missions`) | any farm | farms in territory | own farm |
| Review, quote, deposit, schedule, preflight, start, flight logs, media-uploaded, findings (+ review), review-complete, deliver, reflight | ✓ | — | — |
| Authorize the flight (owner consent) | on the owner's behalf | — | own farm |
| Accept delivery | ✓ | — | own farm |
| Cancel | before delivery | own request, while requested/technically_reviewed/quoted | own farm, while requested/technically_reviewed/quoted |

Pre-flight checks and flight logs are append-only (no edit/delete routes; a database trigger rejects UPDATE); a flight log is corrected by posting a new one with `corrects_log_id`.

## VBA territory

An admin assigns each VBA one or more **areas** (`AgentProfile.territory`: a JSON array of `{province?, district?, sector?, cell?, village?}`; a whole province is allowed). Only admins change it, via `PUT /api/agent-information/:id/territory`; the general agent-profile updates (`POST /`, `PUT /me`, `PUT /:id`) ignore `territory`. Older string entries (`"Gasabo"`, `"Eastern Province"`) are still understood.

`src/utils/agentScope.ts` is the single place the rule lives:

- `farmerScope(req)` → extra Prisma filter on farmer `User`s for list endpoints (`null` for admins). A farmer is inside an area when every level the area names matches the farm address on their profile (home address when the farm address is empty) or the location of any of their farms.
- `canAccessFarmer(req, farmerId)` → record-level check used wherever a route used to check only farmer ownership (farms, land, trees, diseases, harvest lots, farmer-information, membership, profile-access).
- A VBA with **no area sees no farmers** (strict by design). Service requests: a VBA sees those assigned to them plus unassigned ones from farmers in their area.

Locations are validated against the official list from the `rwanda` npm package (`src/services/rwandaLocation.ts`).

## Membership card QR

The QR code printed on a farmer's card encodes `<FRONTEND_URL>/verify/<qr_code_token>`. Because anyone may hold that token, both `GET /api/membership/verify/:token` and `GET /api/profile-access/scan/:token` return only a minimal public view (name, photo, member number, district/sector, validity, verification status) unless the caller is an admin or a VBA serving that farmer. Regenerating the token (lost card) invalidates the old card.

## Deliberate exceptions (not bugs)

- **Documents are not yet territory-scoped.** `documents.ts POST /:id/notarize` still lets any active agent notarize any farmer's document (registration documents have no assignment of their own). Everything else that reads or acts on farmer records is territory-scoped — see "VBA territory".
- **Asymmetric service-request creation.** `harvest`, `harvesting-plan`, and `ipm-routine` requests can be filed by an agent on a farmer's behalf (`farmer_id` in the body); `pest-management` and `property-evaluation` can currently only be filed by the farmer themselves. This wasn't changed during the RBAC audit because it looks like a product decision (these two types may be intended as farmer-initiated-only), not an oversight — flag to product/eng if that's wrong.
- **Pending-farmer list isn't creator-scoped.** Any agent can see pending farmers created by any other agent (`GET /api/pending-farmers` isn't filtered by `created_by`). Left as-is since it reads as a shared intake queue, not a per-agent one.

## Known Swagger accuracy notes

Fixed during this audit: `diseases.ts /registry` GET was documented as public (`security: []`) but requires auth; `forecasting.ts POST /` documented fields that didn't match the implementation (`forecast_date`/`forecast_kg` vs. the real `forecast_year`/`predicted_kg`/etc.); `pending-farmers.ts` had zero Swagger coverage. All fixed in `src/swagger.ts`.
