// Run by the mongo-init service in docker-compose.prod.yml on every start.
// Change streams (live seat updates) and transactions need a replica set, even
// with one server. This makes it the first time, then waits until the server
// takes writes. The member's address is the compose service name, so the API
// reaches it as mongo:27017.
/* global rs, db, sleep, print -- provided by mongosh */
try {
  rs.status();
} catch (err) {
  if (err.codeName !== 'NotYetInitialized') throw err;
  rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] });
}
while (!db.hello().isWritablePrimary) sleep(500);
print('replica set rs0 ready');
