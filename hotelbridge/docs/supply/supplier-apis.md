# Inventory sources — research (October 2026)

All are **candidates**. None is contracted. Each needs a commercial agreement, certification and an
adapter in `server/src/modules/inventory/adapters/`. Facts below come from public pages; confirm
current terms with each supplier's partnerships team.

## B2B bedbanks (fastest route to broad inventory)

| Supplier | What we found | Access model | Fit for HotelBridge |
|---|---|---|---|
| **TBO Holidays** (India HQ) | Hotel XML API; TBO states no cost to access content, you pay per booking, plus a one-time integration fee. Claims 700k+ properties. | Apply via TBO's API team; agency account. | **Strong first pick** if our agencies are India-based — local account management, INR settlement. |
| **RateHawk / ETG** | Official docs: B2B API v3 + Content API; Sandbox and Test environments; certification reviews booking, status and cancellation flows before production keys; B2B payment is from a prepaid **deposit** (partner charges the end customer). | Sign API agreement → certification → production keys. | Good: clean docs, certification checklist maps directly to our booking/reconciliation flows. Deposit model needs cash planning. |
| **Hotelbeds (HBX) APItude** | Booking, Content and Cache APIs; developer portal with self-service onboarding steps; targets tour operators and resellers. | Developer portal + commercial approval. | Strong for Europe and resort destinations. Commercial terms typically scale with volume. |
| **WebBeds (DOTW, Sunhotels…)** | XML (DCML) booking interface; integrators report ~1 week integrations; strong Middle East/Asia via DOTW. | Supplier agreement + credentials. | Good second bedbank, especially for Dubai/Gulf. |
| **Expedia Rapid (B2B standalone)** | Official launch requirements: downstream agents must accept Expedia's agent terms; our charges can't be called "fees" or folded into taxes; Expedia names/logos only with written approval; compliance review before launch; partner-only access. | Application → approval → certification. | Large inventory, but heavier compliance and display rules. Later phase. |

## Direct hotel connectivity (for our own contracts)

| Route | Notes |
|---|---|
| **SiteMinder** | Official docs: *SiteConnect* for booking channels/wholesalers that contract with SiteMinder; *Channels Plus* (REST) for channels wanting many properties via one integration; each API has its own certification (~1 week if well prepared); requires an integration application and partnership agreement. |
| Other channel managers (e.g. eRevMax, which connects TBO) | Same pattern — become a "channel" so contracted hotels can push availability/allocation to us instead of email. |
| **Offline static contracts** (this outreach) | No integration needed. Rates loaded via the contract engine / CSV rate sheet; availability via allocation or on-request. Best margins, slowest to scale. |

## Recommended sequence

1. **Now:** offline yearly contracts with 5–10 hotels per launch city (this outreach).
2. **Next 1–2 months:** one bedbank for breadth — TBO (if India-based agencies) or RateHawk — implement the adapter, pass certification.
3. **Then:** SiteMinder SiteConnect/Channels Plus so contracted hotels can update allocation and rates themselves.
4. **Later:** second bedbank (Hotelbeds or WebBeds) to enable real rate comparison.

## Sources
- RateHawk/ETG integration requirements: https://docs.emergingtravel.com/docs/integration-requirements/
- Expedia Rapid B2B standalone requirements: https://developers.expediagroup.com/rapid/setup/launch-requirements/b2b-standalone
- SiteMinder developer FAQ: https://developer.siteminder.com/get-started/resources/faq · SiteConnect: https://developer.siteminder.com/siteminder-apis/channels/introduction/siteconnect
- TBO XML API: https://www.tboholidays.com/xml_api.htm
- Hotelbeds API overview: https://www.altexsoft.com/blog/hotelbeds-api-integration/ · portal launch: https://www.hbxgroup.com/news-room/press-release/hotelbeds-continues-innovate-launch-api-portal
- WebBeds/DOTW: https://phptravels.com/blog/how-webbeds-api-integration-works · https://travolution.com/news/travelgenix-unveils-webbeds-as-premium-partner
