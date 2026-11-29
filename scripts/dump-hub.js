#!/usr/bin/env node
'use strict';

// Print the hub's full GetFullDataEvent response, to see which fields it
// reports for each aircon and zone (e.g. whether a zone has an open-% value).
//
//   node scripts/dump-hub.js <host> <clientId> <clientSecret> [port]
//
// Output contains your zone names and settings; the credentials are not printed.

const { MyPlaceIQClient } = require('../lib/client');

const [host, clientId, clientSecret, port = '8086'] = process.argv.slice(2);
if (!host || !clientId || !clientSecret) {
  console.error('usage: node scripts/dump-hub.js <host> <clientId> <clientSecret> [port]');
  process.exit(1);
}

const client = new MyPlaceIQClient({ host, port: Number(port), clientId, clientSecret });
client.getFullData()
  .then((body) => console.log(JSON.stringify(body, null, 2)))
  .catch((err) => { console.error(`Failed: ${err.message}`); process.exit(1); });
