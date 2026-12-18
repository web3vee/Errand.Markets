import type { PinSource } from '@/modules/places/domain/places';
import type { LocationValue } from './location-fields';

/** Saved places (docs/architecture/31): a saved place as the post form gets it, and filling a stop from one. Usable on the server too. */

/** A saved place as the post form gets it (contact phone as typed or E.164; '' when none). */
export type SavedPlaceOption = {
  id: string; label: string; serviceAreaId: string; lat: number | null; lng: number | null; pinSource: PinSource;
  landmark: string; contactName: string; contactPhone: string;
};

/** Fill a stop from a saved place. Instructions are per errand, so the stop's own are kept. */
export function fromSavedPlace(sp: SavedPlaceOption, keep?: { instructions: string }): LocationValue {
  return {
    serviceAreaId: sp.serviceAreaId, lat: sp.lat, lng: sp.lng, pinSource: sp.pinSource, landmark: sp.landmark,
    contactName: sp.contactName, contactPhone: sp.contactPhone, instructions: keep?.instructions ?? '', savedPlaceId: sp.id, saveAs: null,
  };
}
