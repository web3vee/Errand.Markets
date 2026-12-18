import { describe, expect, it } from 'vitest';
import { cleanPlaceLabel, normalisePin, PLACE_LABEL_MAX, sameLabel, samePlace } from '@/modules/places/domain/places';
import { fromSavedPlace } from '@/ui/forms/saved-place';

describe('saved places (31)', () => {
  it('cleans labels: trims, single-spaces, cuts long ones, empty is null', () => {
    expect(cleanPlaceLabel('  Mum’s   shop ')).toBe('Mum’s shop');
    expect(cleanPlaceLabel('   ')).toBeNull();
    expect(cleanPlaceLabel(null)).toBeNull();
    expect(cleanPlaceLabel('x'.repeat(60))).toHaveLength(PLACE_LABEL_MAX);
  });

  it('treats labels that differ only in case or spacing as the same', () => {
    expect(sameLabel('Home', ' home ')).toBe(true);
    expect(sameLabel('Home', 'Office')).toBe(false);
  });

  it('stores an area-centre pin as no pin, and rounds real pins', () => {
    expect(normalisePin({ lat: 9.07, lng: 7.4, pinSource: 'area_center' })).toEqual({ lat: null, lng: null, pinSource: 'area_center' });
    expect(normalisePin({ lat: null, lng: 7.4, pinSource: 'device' })).toEqual({ lat: null, lng: null, pinSource: 'area_center' });
    expect(normalisePin({ lat: 9.1234567, lng: 7.4999994, pinSource: 'device' })).toEqual({ lat: 9.123457, lng: 7.499999, pinSource: 'device' });
  });

  it('matches past stops to saved places by area and landmark text', () => {
    expect(samePlace({ serviceAreaId: 'a', landmark: 'Blue  gate' }, { serviceAreaId: 'a', landmark: 'blue gate ' })).toBe(true);
    expect(samePlace({ serviceAreaId: 'a', landmark: 'Blue gate' }, { serviceAreaId: 'b', landmark: 'Blue gate' })).toBe(false);
  });

  it('fills a stop from a saved place, keeping the stop’s own instructions', () => {
    const v = fromSavedPlace({ id: 'p1', label: 'Home', serviceAreaId: 'a', lat: null, lng: null, pinSource: 'area_center', landmark: 'Blue gate', contactName: 'Ada', contactPhone: '' },
      { instructions: 'Ring twice' });
    expect(v).toMatchObject({ serviceAreaId: 'a', landmark: 'Blue gate', contactName: 'Ada', instructions: 'Ring twice', savedPlaceId: 'p1', saveAs: null });
  });
});
