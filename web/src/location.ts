// "Where are you based?" filled in for the developer from the device's location (the browser asks), through
// BigDataCloud's free client-side reverse geocoder; only the resulting "City, ST" is kept. There's no guess from
// the connection: that's where the internet provider is, often a town or two off.

const API = 'https://api.bigdatacloud.net/data/reverse-geocode-client?localityLanguage=en'

interface Place {
  city?: string
  localityInfo?: { administrative?: { adminLevel?: number; name?: string }[] }
  locality?: string
  principalSubdivision?: string
  principalSubdivisionCode?: string
  countryName?: string
  countryCode?: string
}

/** "Rocklin, CA" in the US and Canada, "Berlin, Germany" elsewhere; '' when the answer has no city. */
export function formatPlace(p: Place): string {
  // In the US, BigDataCloud's "city" can be a neighboring city (a Rocklin street came back as "Lincoln"); the last
  // city-level boundary the point falls in (admin level 8) is the actual city. Elsewhere level 8 means other things.
  const cities = p.countryCode === 'US' ? (p.localityInfo?.administrative ?? []).filter((a) => a.adminLevel === 8 && a.name) : []
  const city = (cities.length ? cities[cities.length - 1].name! : p.city || p.locality || '').trim()
  if (!city) return ''
  const region = p.principalSubdivisionCode?.split('-')[1]
  if ((p.countryCode === 'US' || p.countryCode === 'CA') && region) return `${city}, ${region}`
  return [city, p.countryName?.replace(/ \(the\)$/, '')].filter(Boolean).join(', ')
}

async function lookup(query = ''): Promise<string> {
  try {
    const res = await fetch(`${API}${query}`, { signal: AbortSignal.timeout(6000) })
    return res.ok ? formatPlace(await res.json()) : ''
  } catch {
    return ''
  }
}

/**
 * The device's location (the browser asks for permission), with how accurate the phone says it is in meters.
 * Android can grant "approximate" location only, which is blurred by a few kilometers: the city can then be
 * the next town over, so callers say so.
 */
export function preciseLocation(): Promise<{ place: string; accuracy: number }> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve({ place: '', accuracy: 0 })
    // The first fix is often a rough network one; GPS sharpens over a few seconds. Keep the best reading until
    // it's good to ~100 m, or for up to 8 seconds, then look that one up.
    let best: GeolocationPosition | null = null
    let done = false
    const finish = () => {
      if (done) return
      done = true
      navigator.geolocation.clearWatch(watch)
      clearTimeout(timer)
      if (!best) return resolve({ place: '', accuracy: 0 })
      const { latitude, longitude, accuracy } = best.coords
      lookup(`&latitude=${latitude.toFixed(5)}&longitude=${longitude.toFixed(5)}`).then((place) => resolve({ place, accuracy: Math.round(accuracy || 0) }))
    }
    const watch = navigator.geolocation.watchPosition(
      (pos) => {
        if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos
        if (pos.coords.accuracy <= 100) finish()
      },
      () => finish(),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 },
    )
    const timer = setTimeout(finish, 8000)
  })
}

/** What to tell the developer about where the city came from. */
export function locationNote(accuracy: number): string {
  if (accuracy > 1500)
    return `Your phone only shared an approximate location (within about ${Math.round(accuracy / 1000)} km), so this may be a nearby town. Allow “Precise” location for this site in your phone’s settings, or type your city.`
  return 'Filled in from your phone’s location.'
}
