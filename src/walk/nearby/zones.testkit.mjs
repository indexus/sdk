// A stub network's readZones, from the children of one zone at a time.
export const readZonesOf = (read) => async (collection, zones, options) =>
  new Map(await Promise.all(zones.map(async (zone) => [zone, (await read(collection, zone, options)) ?? []])));
