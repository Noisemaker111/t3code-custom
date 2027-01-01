// The weather where this screen is: place from the network address, conditions from Open-Meteo.

export interface SceneWeather {
  readonly temperatureF: number;
  readonly snowing: boolean;
  readonly raining: boolean;
  /** Miles per hour, pushes what is falling sideways. */
  readonly wind: number;
  readonly cloudCover: number;
}

const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86]);
const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);

async function readJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function readLocalWeather(signal: AbortSignal): Promise<SceneWeather> {
  const place = await readJson("https://get.geojs.io/v1/ip/geo.json", signal);
  const forecast = await readJson(
    `https://api.open-meteo.com/v1/forecast?latitude=${Number(place.latitude)}&longitude=${Number(place.longitude)}` +
      "&current=temperature_2m,weather_code,cloud_cover,wind_speed_10m" +
      "&temperature_unit=fahrenheit&wind_speed_unit=mph",
    signal,
  );
  const current = forecast.current as Record<string, number>;
  return {
    temperatureF: current.temperature_2m!,
    snowing: SNOW_CODES.has(current.weather_code!),
    raining: RAIN_CODES.has(current.weather_code!),
    wind: current.wind_speed_10m ?? 0,
    cloudCover: current.cloud_cover ?? 0,
  };
}
