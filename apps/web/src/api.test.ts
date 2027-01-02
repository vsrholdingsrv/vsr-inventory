import { describe, expect, it } from 'vitest';
import { visionStripRects } from './api';

describe('visionStripRects', () => {
  it('always returns exactly six strips covering top to bottom', () => {
    for (let height = 600; height <= 4000; height += 1) {
      const rects = visionStripRects(height);
      expect(rects).toHaveLength(6);
      expect(rects[0].y).toBe(0);
      expect(rects[5].y + rects[5].h).toBe(height);
      for (let i = 1; i < rects.length; i += 1) {
        expect(rects[i].y).toBeGreaterThan(rects[i - 1].y);
        expect(rects[i].y).toBeLessThan(rects[i - 1].y + rects[i - 1].h);
      }
    }
  });
  it('returns no strips for short images', () => {
    expect(visionStripRects(599)).toEqual([]);
  });
});
