// Fictional studio for the public demo.
export interface LayoutItem { namn: string; ny?: boolean; langd?: number; x: number; z: number; y?: number; vridning?: number; skala?: [number, number]; borttagen?: boolean }
export interface HouseSize { namn: "__hus"; w: number; d: number }

export const LOWER_LAYOUT: (LayoutItem | HouseSize)[] = [
  { namn: "__hus", w: 12, d: 8 },
  { namn: "Vägg", ny: true, x: 5, z: 2, langd: 4, vridning: 90 },
  { namn: "Vägg med dörr", ny: true, x: 2.5, z: 4, langd: 5 },
  { namn: "Dubbelsäng", ny: true, x: 2, z: 1.4 },
  { namn: "Sängbord", ny: true, x: 3.5, z: 0.6 },
  { namn: "Garderob", ny: true, x: 0.6, z: 2, vridning: 90 },
  { namn: "U-soffa", ny: true, x: 9, z: 1.6 },
  { namn: "Soffbord", ny: true, x: 9, z: 3 },
  { namn: "TV-bänk", ny: true, x: 9, z: 4 },
  { namn: "Bord", ny: true, x: 2, z: 6 },
  { namn: "Stol", ny: true, x: 2, z: 5.3 },
  { namn: "Stol", ny: true, x: 2, z: 6.7, vridning: 180 },
  { namn: "Vägg med dörr", ny: true, x: 8, z: 5, langd: 4 },
  { namn: "Vägg", ny: true, x: 10, z: 6.5, langd: 3, vridning: 90 },
  { namn: "Köksbänk", ny: true, x: 4.5, z: 7.5 },
  { namn: "Diskho", ny: true, x: 3.6, z: 7.5 },
  { namn: "Handfat", ny: true, x: 8.6, z: 7.45 },
  { namn: "Dusch", ny: true, x: 9.4, z: 5.7 },
  { namn: "Tvättmaskin", ny: true, x: 11, z: 6.6 },
  { namn: "Fönster", ny: true, x: 0, z: 1.8 },
  { namn: "Fönster", ny: true, x: 12, z: 3 },
  { namn: "Hylla", ny: true, x: 0.5, z: 6, vridning: 90 },
  { namn: "Trappa", ny: true, x: 5.7, z: 5 }
];
