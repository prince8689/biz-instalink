// Server-only Google Maps Platform integration through the Lovable connector
// gateway (Places API New, Text Search). Credentials never leave the server.

const SEARCH_TEXT_URL =
  "https://connector-gateway.lovable.dev/google_maps/places/v1/places:searchText";
const MAX_PAGES = 3; // Places API returns at most 3 pages of 20 results.

const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.rating",
  "places.userRatingCount",
  "places.internationalPhoneNumber",
  "places.nationalPhoneNumber",
  "places.googleMapsUri",
  "places.primaryTypeDisplayName",
  "places.websiteUri",
  "nextPageToken",
].join(",");

export interface RawBusiness {
  placeId: string | null;
  name: string;
  phone: string | null;
  rating: number | null;
  ratingCount: number | null;
  address: string | null;
  mapsUrl: string | null;
  googleCategory: string | null;
  website: string | null;
}

interface PlaceResult {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  rating?: number;
  userRatingCount?: number;
  internationalPhoneNumber?: string;
  nationalPhoneNumber?: string;
  googleMapsUri?: string;
  primaryTypeDisplayName?: { text?: string };
  websiteUri?: string;
}

interface SearchTextResponse {
  places?: PlaceResult[];
  nextPageToken?: string;
  error?: { code?: number; message?: string; status?: string };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeKeyPart(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function gatewayHeaders(): Record<string, string> {
  const lovableKey = process.env["LOVABLE_API_KEY"];
  const connectionKey = process.env["GOOGLE_MAPS_API_KEY"];
  if (!lovableKey || !connectionKey) {
    throw new Error("Google Maps Platform is not connected for this project.");
  }
  return {
    Authorization: `Bearer ${lovableKey}`,
    "X-Connection-Api-Key": connectionKey,
    "Content-Type": "application/json",
    "X-Goog-FieldMask": FIELD_MASK,
  };
}

async function searchPage(
  textQuery: string,
  pageToken?: string,
  locationBias?: { circle: { center: { latitude: number; longitude: number }; radius: number } },
): Promise<SearchTextResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(SEARCH_TEXT_URL, {
      method: "POST",
      headers: gatewayHeaders(),
      body: JSON.stringify({
        textQuery,
        pageSize: 20,
        ...(pageToken ? { pageToken } : {}),
        ...(locationBias ? { locationBias } : {}),
      }),
      signal: controller.signal,
    });
    const data = (await res.json()) as SearchTextResponse & { type?: string };
    if (data.type === "metered_consent_required") {
      throw new Error(
        "Google Maps connection is paused: its usage terms need to be accepted on the connection in Lovable (Connectors → Google Maps Platform).",
      );
    }
    if (!res.ok || data.error) {
      const status = data.error?.status ?? `HTTP ${res.status}`;
      const message = data.error?.message ?? "";
      if (res.status === 429 || data.error?.status === "RESOURCE_EXHAUSTED") {
        throw new Error("Google Maps rate limit reached. Please wait a moment and try again.");
      }
      if (res.status === 403 || data.error?.status === "PERMISSION_DENIED") {
        throw new Error(
          `Google Maps request denied${message ? `: ${message}` : ""}. Check the Google Maps connection.`,
        );
      }
      throw new Error(`Google Maps error: ${status}${message ? ` - ${message}` : ""}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

const GEOCODE_URL = "https://connector-gateway.lovable.dev/google_maps/maps/api/geocode/json";
const BIAS_RADIUS_M = 25000; // ~25 km around the city, like Google Maps' visible area.

/** Finds the city centre through the Google Maps connector (Geocoding). */
async function geocodeCity(city: string): Promise<{ latitude: number; longitude: number } | null> {
  try {
    const headers = gatewayHeaders();
    const res = await fetch(`${GEOCODE_URL}?address=${encodeURIComponent(city)}`, {
      headers: { Authorization: headers["Authorization"] ?? "", "X-Connection-Api-Key": headers["X-Connection-Api-Key"] ?? "" },
    });
    if (!res.ok) {
      console.error(`Geocode failed [${res.status}]: ${await res.text()}`);
      return null;
    }
    const data = (await res.json()) as {
      results?: Array<{ geometry?: { location?: { lat?: number; lng?: number } } }>;
    };
    const loc = data.results?.[0]?.geometry?.location;
    if (loc?.lat == null || loc.lng == null) return null;
    return { latitude: loc.lat, longitude: loc.lng };
  } catch (error) {
    console.error("Geocode error:", error);
    return null;
  }
}

/**
 * Searches the Google Maps connector the way Google Maps does: the city is
 * geocoded and every query is biased to a ~25 km circle around it, so nearby
 * businesses outside the exact town also show up. Query variants run in
 * parallel (each walking all pages) and results are deduped by Place ID.
 */
export async function fetchBusinesses(
  city: string,
  category: string,
): Promise<{ businesses: RawBusiness[]; rawCount: number }> {
  const center = await geocodeCity(city);
  const locationBias = center
    ? { circle: { center, radius: BIAS_RADIUS_M } }
    : undefined;

  const queries = [
    `${category} in ${city}`,
    `${category} near ${city}`,
    `best ${category} near ${city}`,
    ...(locationBias ? [category] : []),
  ];

  const seen = new Set<string>();
  const businesses: RawBusiness[] = [];
  let rawCount = 0;
  let firstError: unknown;

  const runQuery = async (textQuery: string) => {
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let data: SearchTextResponse;
      try {
        data = await searchPage(textQuery, pageToken, locationBias);
      } catch (error) {
        firstError ??= error;
        return;
      }
      const places = data.places ?? [];
      rawCount += places.length;

      for (const place of places) {
        const key = place.id
          ? `pid:${place.id}`
          : `na:${normalizeKeyPart(place.displayName?.text)}|${normalizeKeyPart(place.formattedAddress)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        businesses.push({
          placeId: place.id ?? null,
          name: place.displayName?.text ?? "",
          phone: place.internationalPhoneNumber ?? place.nationalPhoneNumber ?? null,
          rating: place.rating ?? null,
          ratingCount: place.userRatingCount ?? null,
          address: place.formattedAddress ?? null,
          mapsUrl:
            place.googleMapsUri ??
            (place.id ? `https://www.google.com/maps/place/?q=place_id:${place.id}` : null),
          googleCategory: place.primaryTypeDisplayName?.text ?? null,
          website: place.websiteUri ?? null,
        });
      }

      if (!data.nextPageToken) return;
      pageToken = data.nextPageToken;
      // The next page token needs a brief moment before it becomes valid.
      await sleep(1200);
    }
  };

  await Promise.all(queries.map(runQuery));

  if (businesses.length === 0 && firstError) throw firstError;
  return { businesses, rawCount };
}
