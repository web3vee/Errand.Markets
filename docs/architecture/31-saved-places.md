# 31 — Saved places

Every stop asks for an area, a pin and a landmark note. In both launch markets places are found by
landmarks more than street addresses, and someone who orders from home twice a week was typing the same
directions every time. Now a customer can **save a place once** ("Home", "Office", "Mum's shop") and
**pick it** when they post.

## The flow

1. **Save while posting.** Under each stop on the post form: "Save this place for next time", then a
   name. The place is saved when the errand (or schedule, 19) is posted. Saving under a name already
   used replaces that place, so "Home" can be corrected by saving it again.
2. **Pick while posting.** With saved places, each stop starts with "Use a saved place". Picking one
   fills the area, pin, landmark and contact; the stop's instructions are kept, because they belong to
   the errand. If the customer then changes something, the box offers "Update “Home” with these
   details".
3. **Manage.** `/[market]/account/places` ("Saved places", linked from Account) lists them, most
   recently used first, with **Use for an errand** (opens the post form with the drop-off filled in),
   **Edit** and **Remove**. "Add a place" uses the same area, pin and landmark fields as a stop.
4. **From your recent errands.** The same page offers up to 5 stops from the customer's own past errands
   that aren't saved yet (one per area and landmark), each saved with just a name.

A place in an area no longer served is listed as such and can't be picked or used until it's edited to
another area.

## Data

- `saved_places (id, user_id, market_id, label, service_area_id, lat, lng, pin_source, landmark,
  contact_name, contact_phone_e164, created_at, updated_at, last_used_at)`. No pin (`lat`/`lng` null,
  `pin_source = 'area_center'`) means the area's centre, so a stop saved without a device pin follows the
  area if its centre moves.
- **Private.** RLS lets only the owner read their rows. Clients can't write; the server does, through
  `modules/places/service.ts`. Runners and staff never read this table.
- **Errands keep their own copy.** Posting copies the stop into `places` as before, so editing or
  removing a saved place never changes an errand, and a Runner sees a place only on an errand, under
  the existing rule (exact pin and contact only after payment, 11).
- **Limits (Q61).** At most **10 places per person** and one per name (ignoring case). Names are up to
  40 characters, landmarks 3 to 200. The post form checks the limit before posting, so a full list never
  leaves a half-done post; a place that still can't be saved afterwards doesn't undo the errand.
- **Checks, in the service and the database.** The area must be in the owner's market and in service,
  and a pin must fall inside it (as for a stop). The database also checks the owner's market, the area's
  market, the limit (serialised per person), the name and landmark lengths, the phone format and the pin
  shape, and that a place never moves to another person or market.

## Account data (14)

"Download my data" includes `savedPlaces` (name, area, pin, landmark, contact, dates). Deleting an
account **deletes** its saved places: unlike the places on errands, they're not part of any errand
record. Pins of customers' homes are covered by compliance flag BOTH-4.

## Not built yet

- Saving places for a business team to share (18).
- Saving a place from a finished errand's page in one tap.
- Picking a place on a map (there's no maps key yet; the pin comes from the device, 11).
- Offering a saved place's instructions too ("ring twice"): they stay per errand for now.
