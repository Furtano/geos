import { useEffect, useState } from "react";
import { distanceInMeters } from "./photoSearch";

export type Place = {
  id: string;
  name: string;
  description: string;
  lat: number;
  lon: number;
  // Straßen und Adressen: Gleiche Namen gibt es schon im Nachbarort.
  isAddress?: boolean;
  // Die getippte Hausnummer stimmt genau.
  isExact?: boolean;
};

type WikipediaPage = {
  pageid: number;
  title: string;
  index: number;
  description?: string;
  coordinates?: { lat: number; lon: number }[];
};

type PhotonFeature = {
  geometry: { coordinates: [number, number] };
  properties: {
    osm_type: string;
    osm_id: number;
    type?: string;
    name?: string;
    street?: string;
    housenumber?: string;
    postcode?: string;
    city?: string;
    country?: string;
  };
};

// Vorschläge beim Tippen kommen aus zwei Diensten, die für Autovervollständigung gebaut
// sind: Die Präfixsuche der Wikipedia kennt Sehenswürdigkeiten, Bahnhöfe und Orte, Photon
// Straßen und Hausnummern aus OpenStreetMap. Nominatim verbietet Autovervollständigung.
const WIKIPEDIA_API = "https://de.wikipedia.org/w/api.php";
const PHOTON_API = "https://photon.komoot.io/api/";
const TIMEOUT_MS = 8000;

// Hausnummern in der Eingabe: „65“, „12a“, „12 a“, „1-5“.
const houseNumbers = (query: string) =>
  (
    query.toLocaleLowerCase("de").match(/\d+(?:\s?[a-z](?![a-zäöüß]))?/g) ?? []
  ).map((n) => n.replace(/\s/g, ""));

async function fetchJson(url: string, signal: AbortSignal) {
  const res = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchWikipedia(
  query: string,
  _near: string,
  signal: AbortSignal,
): Promise<Place[]> {
  const params = new URLSearchParams({
    action: "query",
    generator: "prefixsearch",
    gpssearch: query,
    gpslimit: "20",
    gpsnamespace: "0",
    prop: "coordinates|description",
    // Ohne Angabe liefert die API nur zehn Koordinaten je Anfrage, die übrigen
    // Orte sähen aus wie Artikel ohne Ort. Bei „Berlin“ fehlte so Berlin selbst.
    colimit: "max",
    redirects: "1",
    format: "json",
    formatversion: "2",
    origin: "*",
  });
  const data = await fetchJson(`${WIKIPEDIA_API}?${params}`, signal);
  const pages: WikipediaPage[] = data.query?.pages ?? [];
  // Nur Artikel mit Koordinaten sind Orte; Personen und Begriffe fallen
  // raus. Die Präfixsuche ist unscharf und folgt Weiterleitungen („Eiffelt“
  // liefert auch „Eisfeld“ und „Altnauer Steg“), darum muss der Titel
  // wirklich mit der Eingabe beginnen.
  const prefix = query.toLocaleLowerCase("de");
  return pages
    .filter(
      (page) =>
        page.coordinates?.length &&
        page.title.toLocaleLowerCase("de").startsWith(prefix),
    )
    .sort((a, b) => a.index - b.index)
    .map((page) => ({
      id: `wikipedia:${page.pageid}`,
      name: page.title,
      description: page.description ?? "",
      lat: page.coordinates![0].lat,
      lon: page.coordinates![0].lon,
    }));
}

async function fetchPhoton(
  query: string,
  near: string,
  signal: AbortSignal,
): Promise<Place[]> {
  const params = new URLSearchParams({ q: query, lang: "de", limit: "10" });
  // Treffer in der Nähe zuerst, sonst führt „Hauptstraße 5“ irgendwohin.
  if (near) {
    const [lat, lon] = near.split(",");
    params.set("lat", lat);
    params.set("lon", lon);
  }
  const data = await fetchJson(`${PHOTON_API}?${params}`, signal);
  const numbers = houseNumbers(query);

  return ((data.features ?? []) as PhotonFeature[])
    .filter(
      ({ properties: p }) =>
        p.type === "street" || (p.type === "house" && numbers.length > 0),
    )
    .map(({ geometry, properties: p }) => {
      const address = p.street
        ? `${p.street} ${p.housenumber ?? ""}`.trim()
        : "";
      const city = [p.postcode, p.city].filter(Boolean).join(" ");
      const matches =
        !!p.housenumber &&
        numbers.includes(
          p.housenumber.toLocaleLowerCase("de").replace(/\s/g, ""),
        );
      return {
        // Gesuchte Hausnummer zuerst, davon die reine Adresse vor Läden im Haus.
        rank: matches ? (p.name ? 1 : 0) : 2,
        place: {
          id: `photon:${p.osm_type}${p.osm_id}`,
          name: p.name || address,
          description: [p.name && address, city, p.country]
            .filter(Boolean)
            .join(", "),
          lat: geometry.coordinates[1],
          lon: geometry.coordinates[0],
          isAddress: true,
          isExact: matches,
        },
      };
    })
    .filter(({ place }) => place.name)
    .sort((a, b) => a.rank - b.rank)
    .map(({ place }) => place)
    .filter(
      (place, i, all) =>
        all.findIndex(
          (other) =>
            other.name === place.name &&
            other.description === place.description,
        ) === i,
    );
}

// Hängt an `first` alles aus `second` an, was nicht schon drinsteht.
export function mergePlaces(first: Place[], second: Place[]) {
  const isKnown = (place: Place) =>
    first.some(
      (other) =>
        other.name.toLocaleLowerCase("de") ===
          place.name.toLocaleLowerCase("de") &&
        distanceInMeters(other.lat, other.lon, place.lat, place.lon) <
          (place.isAddress ? 200 : 20000),
    );
  return [...first, ...second.filter((place) => !isKnown(place))];
}

type Loader = typeof fetchPhoton;

// `undefined` heißt: lädt noch. `null` heißt: Dienst antwortet nicht.
function useSource(
  query: string,
  near: string,
  enabled: boolean,
  load: Loader,
) {
  const key = `${near}|${query}`;
  const [result, setResult] = useState<{
    key: string;
    places: Place[] | null;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const places = await load(query, near, controller.signal);
        setResult({ key, places });
      } catch {
        if (controller.signal.aborted) return;
        setResult({ key, places: null });
      }
    }, 250);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, key, query, near, load]);

  return enabled && result?.key === key ? result.places : undefined;
}

// Jeder Dienst wird angezeigt, sobald er antwortet; fällt einer aus, bleibt der andere.
export function usePlaceSuggestions(
  query: string,
  near: string,
  enabled: boolean,
) {
  const wikipedia = useSource(query, "", enabled, fetchWikipedia);
  const photon = useSource(query, near, enabled, fetchPhoton);
  // Wer eine Zahl tippt, sucht meist eine Adresse.
  const [first, second] = /\d/.test(query)
    ? [photon, wikipedia]
    : [wikipedia, photon];
  return {
    places: mergePlaces(first ?? [], second ?? []),
    loading: wikipedia === undefined || photon === undefined,
    failed: wikipedia === null && photon === null,
  };
}
