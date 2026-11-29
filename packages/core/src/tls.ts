/**
 * How AAS speaks TLS as a client (the model relay to providers, a library fetched over HTTPS): TLS 1.2 or later, and
 * only AEAD cipher suites with forward secrecy, never CBC (ASVS V12.1.1, V12.1.2). TLS 1.3's own suites are AEAD.
 */
export const TLS_CLIENT = {
  minVersion: 'TLSv1.2',
  ciphers: [
    'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256', 'TLS_AES_128_GCM_SHA256',
    'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384', 'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305',
    'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
  ].join(':'),
} as const;
