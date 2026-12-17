# 30 — Profiles: photo, skills and profile strength

People trust a stranger at their door more when they've seen a face and a few words. This stage
adds a profile photo for everyone, lets Runners say which kinds of errand they like doing, and shows
Runners how complete their profile is. It also redesigns the three profile screens: Account,
Runner profile (editing) and the Runner profile customers see (docs/architecture/26).

## Profile photo

- **Who can add one:** any account, from **Account → Profile** or the top of **Runner profile**.
- **Upload:** `POST /api/media` with `kind=avatar` (same limits and rate limit as every upload). The
  phone downscales to 1024 px; the server checks it's really a JPEG/PNG/WebP, strips all metadata
  (location included), and crops it to a **512 px square** (`fit: cover`, centred on the most
  interesting area), stored as WebP. Then `setProfilePhoto` makes it the photo.
- **Change or remove:** the old file is set to be deleted at once (`media.remove_after = now`); the
  media sweep deletes it from storage. The `media` row stays, as for every removed file.
- **Who can see it** (`resolveMediaForViewer`): the owner; anyone who has had an errand with the
  owner, either way round (customer ↔ Runner, from acceptance on); and ops or support staff of the
  owner's market. Only the **current** photo of an **active** account. Same reach as the Runner
  profile itself (Q53), so a photo never reaches someone the person hasn't worked with.
- **Where it shows:** Account header, the header's Account link, Runner profile, and the profile
  customers see. Without a photo, initials on the accent tint.
- **Account deletion:** cleared with the other personal details; the file goes at once (as before,
  docs/architecture/14). The data export lists its upload id (`profile.profile_photo_upload_id`).

**In the database** (migration 0055): `users.avatar_media_id` references `media`. A trigger only
accepts the user's own upload of kind `avatar` that isn't removed or due for removal. Clients have no
column grant: only the server sets it. An `avatar` upload can never be attached to an errand, chat or
support thread (check constraint).

## Runner skills

Runners pick the kinds of errand they like doing from the market's own errand categories (Shopping,
Pickups, Documents, Deliveries, Business tasks…) on the Runner profile form. Optional. They show as
tags under "Errands they like doing" on the profile customers see, and in the data export
(`runnerProfile.skills`).

`runner_skills (user_id, category_id)`, like `runner_service_areas`: the Runner reads and changes
their own; ops read them in their markets. A trigger only accepts **active** categories of the
Runner's own market. Skills don't affect which errands a Runner is shown or offered: that is still
areas, availability and verification.

## Profile strength (Runners)

Shown on Runner profile (a meter and a checklist; each open item jumps to its field) and as a small
meter on Account. Five items, each counts the same (`identity/domain/completeness.ts`):

| Item | Done when |
|---|---|
| Photo | a profile photo is set |
| Areas | at least one area (required to save, so done after the first save) |
| About you | at least 20 characters |
| Skills | at least one kind of errand |
| Emergency contact | name and number both set |

It is advice only: nothing is blocked or hidden for an incomplete profile.

## Saving the Runner profile

New Runners still go on to verification after saving. **Verified** Runners now stay on their profile
with "Your profile is saved." (the button reads "Save changes"). Error messages the form could show
(no area picked, bio too long, bad emergency number, an area or kind of errand no longer offered) now
all have text in every language; before this, some showed their message key.
