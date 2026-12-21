const parsed = (url: string): URL | null => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/** A URL's host, its port with it when it names one, or null when it is no URL ("https://", "http://a b": trackers store such links). */
export const hostOf = (url: string): string | null => parsed(url)?.host || null;

/** A URL's host without the port, or null when it is no URL. */
export const hostnameOf = (url: string): string | null => parsed(url)?.hostname || null;
