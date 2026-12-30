/**
 * The folders a browser kept for the Desk chat before 0.3.7, in IndexedDB: nothing reads them
 * any more. Signing out still forgets them (they are the account's, not the device's).
 */
export function forgetAllFolders(): void {
  try {
    indexedDB.deleteDatabase("inkledger-desk-code");
  } catch {
    // No IndexedDB here: nothing was stored.
  }
}
