// Rooms, floors and fixed camera views: plain data without three.js, so the panels can use it
// before the 3D code has been loaded.

export type Floor = "up" | "down";
export type RoomId = "guest" | "allrum" | "mitt" | "sovrum" | "sovrum2" | "entre" | "vardagsrum" | "kok" | "badrum" | "tvatt";
/** The ground floor sits 3.6 m below the upper floor (as in the prototype). */
export const LY = -3.6;
export const LW = 12, LD = 8; // ground floor size (layout "__hus")
export type DeviceId = "ps5" | "govee";

export type V3 = [number, number, number];
export interface View { cam: V3; tgt: V3 }

// Ground floor rooms: floor area [x1, z1, x2, z2] and the direction the camera looks in from.
// Most rooms are seen from the front; the living room from the sofa towards the TV; the kitchen
// from the living-room side so the counters face the camera. Walls in the way are lowered (cutaway).
export const LOWER: Record<string, { name: string; area: [number, number, number, number]; dir: V3; focus?: [number, number, number, number, number] }> = {
  sovrum:     { name: "Sovrum",     area: [0, 0, 5, 4],     dir: [0, 5.6, 3.6] },
  sovrum2:    { name: "Matplats",   area: [0, 4, 3, 8],  dir: [0, 5.6, 3.6] },
  entre:      { name: "Entré",      area: [5, 4, 8, 8], dir: [0, 5.6, 3.8] },
  vardagsrum: { name: "Vardagsrum", area: [5, 0, 12, 4],   dir: [0, 3.2, -2.6], focus: [7, 0, 11, 4, 2] },
  kok:        { name: "Kök",        area: [3, 4, 5, 8],  dir: [0, 5.6, -3.4] },
  badrum:     { name: "Badrum",     area: [8, 4, 10, 8], dir: [0, 5.6, 3.6] },
  tvatt:      { name: "Tvättstuga", area: [10, 4, 12, 8], dir: [0, 5.6, 3.6] }
};
const lowerRoom = (id: string): View & { name: string; center: V3; floor: Floor } => {
  const r = LOWER[id], [x1, z1, x2, z2] = r.area, c: V3 = [(x1 + x2) / 2, LY + 0.4, (z1 + z2) / 2];
  return { name: r.name, floor: "down", center: c, tgt: c, cam: [c[0] + r.dir[0], c[1] + r.dir[1], c[2] + r.dir[2]] };
};

// Desktop: fixed camera views from the prototype (upper floor); ground floor views are fitted.
export const ROOMS: Record<RoomId, View & { name: string; center: V3; floor: Floor }> = {
  guest:  { name: "Studio",     floor: "up", center: [2, 0.4, 3.5],  cam: [2, 8, 6],  tgt: [2, 0.3, 3.5] },
  allrum: { name: "Allrum",      floor: "up", center: [8.2, 0.4, 3.2],  cam: [8.1, 4.8, 9.6],  tgt: [8.1, 0.4, 2.8] },
  mitt:   { name: "Spelrum",    floor: "up", center: [12.3, 0.4, 3.2], cam: [10.9, 2.7, 4.3], tgt: [13.3, 1.0, 1.05] },
  sovrum: lowerRoom("sovrum"), sovrum2: lowerRoom("sovrum2"), entre: lowerRoom("entre"), vardagsrum: lowerRoom("vardagsrum"),
  kok: lowerRoom("kok"), badrum: lowerRoom("badrum"), tvatt: lowerRoom("tvatt")
};
