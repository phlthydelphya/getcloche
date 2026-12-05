export function newRoomId(cryptoObj: Crypto = crypto): string {
  const bytes = cryptoObj.getRandomValues(new Uint8Array(16));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
