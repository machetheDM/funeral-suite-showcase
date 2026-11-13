/**
 * Sends a transaction's queries to the database driver one at a time.
 *
 * Every read and write here runs inside a transaction, because that is where
 * the parlour's id is set for row-level security. A transaction is one
 * connection. When a read asks for several related tables at once (a case
 * file asks for nine), Prisma starts those queries together on that one
 * connection and leaves the driver to queue them.
 *
 * The driver still does, but it has said it will stop: "Calling
 * client.query() when the client is already executing a query is deprecated
 * and will be removed in pg@9.0". Until this was here that warning was the
 * red "1 Issue" badge on every signed-in page of the development server,
 * and a line in the server's log the first time anybody opened a case file.
 *
 * So the queue is kept here instead. Nothing runs in a different order: the
 * driver was already running them first-asked, first-run. The only change is
 * who holds the line.
 *
 * This is a stand-in for a fix that belongs in Prisma. If a later Prisma
 * waits its own turn, this does no harm and can be removed; the test beside
 * it says whether it is still needed, by failing when it is taken out.
 */

type RawQueries = {
  queryRaw(query: never): Promise<unknown>;
  executeRaw(query: never): Promise<unknown>;
};

export function oneAtATime<T extends RawQueries>(transaction: T): T {
  // Always settles as fulfilled, so one failed query cannot jam the line.
  // What happens to the queries behind a failure is still Postgres's to
  // say: it refuses them until the transaction is rolled back.
  let lastInLine: Promise<unknown> = Promise.resolve();

  function inTurn<Q, R>(run: (query: Q) => Promise<R>): (query: Q) => Promise<R> {
    return (query) => {
      const mine = lastInLine.then(() => run(query));
      lastInLine = mine.catch(() => undefined);
      return mine;
    };
  }

  transaction.queryRaw = inTurn(transaction.queryRaw.bind(transaction)) as T["queryRaw"];
  transaction.executeRaw = inTurn(transaction.executeRaw.bind(transaction)) as T["executeRaw"];
  return transaction;
}
