import { useEffect, useState } from 'react';
import { apiUrl, getStoredSession } from '../../../auth';

export type CalibrationUnit = 'm' | 'mm' | 'cm' | 'ft' | 'in';

export const CALIBRATION_UNIT_TO_M: Record<CalibrationUnit, number> = {
  m: 1.0,
  mm: 0.001,
  cm: 0.01,
  ft: 0.3048,
  in: 0.0254,
};

export function isRasterFile(file: File): boolean {
  return /\.(pdf|png|jpe?g)$/i.test(file.name);
}

export function isRasterRawData(rawData: any): boolean {
  return Boolean(rawData && rawData.source_kind === 'raster' && rawData.image_url);
}

/**
 * Computes meters-per-pixel scale_to_m from two clicked pixel-space points and a real-world distance.
 */
export function computeScaleToMFromTwoPoints(
  p1: [number, number],
  p2: [number, number],
  realDistance: number,
  unit: CalibrationUnit
): number | null {
  const pxDist = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
  if (!Number.isFinite(pxDist) || pxDist < 1e-6) return null;
  if (!Number.isFinite(realDistance) || realDistance <= 0) return null;
  const factor = CALIBRATION_UNIT_TO_M[unit] ?? 1.0;
  return (realDistance * factor) / pxDist;
}

/**
 * Loads the raster PNG backdrop for a PDF/image sheet using Bearer auth or guest share token.
 */
export function useRasterBackdropImage(rawData: any, shareToken?: string): HTMLImageElement | null {
  const [imgEl, setImgEl] = useState<HTMLImageElement | null>(null);
  const imageUrl: string = isRasterRawData(rawData) ? String(rawData.image_url) : '';

  useEffect(() => {
    if (!imageUrl) {
      setImgEl(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    const token = getStoredSession()?.access_token;
    const sep = imageUrl.includes('?') ? '&' : '?';
    const fullUrl =
      !token && shareToken
        ? apiUrl(`${imageUrl}${sep}share_token=${encodeURIComponent(shareToken)}`)
        : apiUrl(imageUrl);

    fetch(fullUrl, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
      .then((res) => {
        if (!res.ok) throw new Error('Failed to load blueprint image');
        return res.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          if (!cancelled) setImgEl(img);
        };
        img.src = objectUrl;
      })
      .catch(() => {
        if (!cancelled) setImgEl(null);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [imageUrl, shareToken]);

  return imgEl;
}
