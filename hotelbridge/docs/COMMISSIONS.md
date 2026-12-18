# Commission tracker

For **direct-billed bookings**: the client pays the hotel, and the hotel pays HotelBridge a commission on
**room revenue** (default **10%**; taxes, city tax, F&B and extras excluded) **only after the hotel has received full
payment**. (Platform bookings sold at net rates are accounted for in Bookings/Finance instead.)

## Per booking (`COM-XXXXXX`)

Hotel, guest/group, hotel's booking reference, stay dates, room nights, currency, room revenue, commission rate and
**commission due**; the hotel's payment status (not paid / partly / paid in full + date); commission invoice
(`CI-XXXXXX`, sent to, sent via, due date from payment terms, default 30 days); reminders; payments received;
full history and ledger lines. Links to an outreach request (`RFQ-`/`CRQ-`), group enquiry or contract where relevant.

## Status (derived from the facts, never typed in)

| Status | Meaning |
|---|---|
| Upcoming stay | Check-out not reached yet |
| Awaiting hotel payment | Stay over; hotel not yet confirmed as paid in full (flagged after 14 days) |
| Ready to invoice | Hotel paid in full; commission not invoiced (flagged) |
| Invoiced / Partly received | Invoice sent, not fully paid, not yet due |
| **Overdue** | Past the invoice due date with a balance (flagged as urgent) |
| Received | Paid in full |
| Cancelled / Written off | Booking didn't go ahead / invoiced balance abandoned |

## Rules enforced

- No invoice until the hotel's full payment is recorded (with its date).
- Room revenue can change (attrition, no-shows) until invoiced — with a recorded reason; afterwards it is fixed.
- One invoice per booking; payments can't exceed what's outstanding; recorded payments can't be edited.
- Cancel only before invoicing; write off only after (reverses the unpaid revenue).
- Totals are per currency, never mixed.

## Accounting

Invoiced: Dr `commission_receivable` / Cr `net_revenue`. Received: Dr `cash` / Cr `commission_receivable`.
Written off: Dr `net_revenue` / Cr `commission_receivable` (outstanding part). Expected commission is **not** revenue.
VAT/GST on commission is not handled — confirm treatment with an accountant.

## Getting bookings in

Console → Commissions → *Add booking* (or *Add commission* on an outreach request), or from a Claude chat:

```
POST /api/intake/commissions
Authorization: Bearer <INTAKE_API_TOKEN>
{ "outreachReference": "RFQ-ABC234",            // or "hotelName"
  "guestOrGroup": "Spring tour group", "hotelBookingRef": "G-889",
  "checkIn": "2027-05-12", "checkOut": "2027-05-15", "roomNights": 45,
  "currency": "EUR", "roomRevenueMinor": 1245000, "commissionRateBps": 1000, "paymentTermsDays": 30 }
```

## Invoices

Printable commission invoice per booking. It shows *"Not a valid tax invoice yet"* until `COMPANY_LEGAL_NAME`,
`COMPANY_ADDRESS`, `COMPANY_TAX_ID` and `COMPANY_BANK_DETAILS` are configured. Emailing invoices and reminders uses
the same mailer as outreach (development outbox now; real email only with Resend + `OUTREACH_LIVE_SEND=true`).
