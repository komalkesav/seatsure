# Stage 5b notes: fairer opening and verified accounts

For interview prep. Everything here is shown by the tests in `api/test/opening.test.ts`, `api/test/otp.test.ts` and `api/test/ratelimit.test.ts`. No load run was made in this stage; nothing here changes the claim rate.

## What was built, in plain words

**Timed opening.** A rush train can have an opening time. If you join before it, you don't get a place yet: you wait in a "pre-queue". At the opening time everyone in the pre-queue gets a place in a random order, like a raffle. Anyone who joins after the opening goes behind all of them, in the order they arrive. So being a few milliseconds faster than everyone else before the opening is worth nothing.

**Verified accounts.** Before you can join any queue, you confirm your email with a 6-digit code: you ask for a code, then type it in. Once done, your account stays verified. In this project the code is not emailed: it is printed in the server's log (demo mode), because sending real email needs a provider the owner has not approved. **In demo mode this verifies nothing.**

## How it works, one level down

### Timed opening

All of it is in Redis, as before, with each step that changes something done by one Lua script.

- **Before opening:** the join script compares Redis's clock with the opening time. If it is earlier, the user goes into a Redis set, `prequeue:{journey}`. A set holds each user once, so pressing join ten times still counts once. The page's check-ins keep the heartbeat, as in the normal queue.
- **After opening, nothing more goes into the set.** The same script makes that choice with the same clock. So once the opening time has passed, the set can no longer change. That is what makes the switch safe; there is no separate phase flag.
- **Opening:** the once-a-second admission loop (one process) checks for pre-queues whose time has come.
  1. Read the whole set.
  2. Sort it, then shuffle it in Node with Fisher-Yates and `crypto.randomInt`.
  3. Call one Lua script with that order. It gives the users places -n, ..., -1 and deletes the set. It only does this if the list is exactly the set: no one missing, nobody extra, nobody twice. Otherwise it changes nothing and the next round tries again.
- **Why negative places:** people who join after the opening get arrival numbers 1, 2, 3, ... as before. -n to -1 sort before all of them, so the shuffled block is in front without having to reserve numbers.
- **Joins during the switch** (after the opening time, before the write):
  - A pre-queue user who joins again or checks in is told "opening" and is not added a second time.
  - A new user gets the next arrival number, behind where the block will be.
  - The admission loop lets nobody in while the pre-queue still exists, so a new user can't get in ahead of the block.
- **Crash:** reading and shuffling change nothing. If the process dies before the write, the set is still there and the next round draws again. The write is one script, so it happens completely or not at all.

### Fisher-Yates

Walk from the last item to the second. At each position i, pick j uniformly from 0 to i (inclusive) and swap items i and j. Every order is then equally likely: n choices, then n-1, ..., gives n! equally likely paths, one per order.

Two classic mistakes, both caught by a test that shuffles three items 60,000 times and expects each of the 6 orders about 10,000 times:
- Picking j from 0 to i-1 (Sattolo's algorithm) never leaves an item where it was: only 2 of the 6 orders ever come up.
- Swapping each position with any position (0 to n-1) gives n^n paths, which can't split evenly over n! orders: for three items, some orders come up 8,889 times and others 11,111.

`crypto.randomInt` instead of `Math.random`: `Math.random` is not built to be unpredictable, and someone who sees enough of its outputs can work out the next ones. With money and seats at stake, the raffle should not be predictable.

### Email code

- **Asking:** a 6-digit code from `crypto.randomInt`. Stored on the user is a keyed hash (HMAC-SHA256 with the server secret), never the code. It also stores the expiry (10 minutes) and a try counter (0). Asking again replaces the code and resets the tries, so a user has one code at a time.
- **Checking:** one atomic MongoDB update first takes a try, and only if fewer than 5 are used and the code hasn't expired. Only then is the hash compared, in constant time.
  - Because the try is taken before the compare, 20 guesses sent at once still get only 5 tries between them. A test shows exactly 5 "wrong code" and 15 "no valid code" answers.
  - Right code: the account is marked verified and the code removed, so it works once.
- **Token:** the answer is a new token that says `emailVerified: true`, and login says the same for verified accounts. The queue reads it from the token, so a refused join costs no database read (PERFORMANCE rule 1).
- **Limits:** 3 codes per 10 minutes per user, plus the existing per-address limit on `/api/auth`.

## Why this and not the alternative

- **Raffle at opening, not first come first served.** First come rewards whoever reaches the server first, which is a script on a fast connection. Queue-it's virtual waiting room works the same way: randomize everyone who arrives before a timed sale and put later arrivals at the back.
- **Time as the switch, not a phase flag.** The join script and the opener both ask Redis's clock, so they can't disagree. A flag would have to be set by someone at the right moment, and joins between "time passed" and "flag set" would need their own rule.
- **Shuffle in Node, write in Lua.** Lua inside Redis has only `math.random`. Shuffling in Node splits the work into read, shuffle and write, but only the write changes anything, and it checks that the set is still what was read.
- **Keyed hash for the code, not plain SHA-256 or bcrypt.** There are only a million 6-digit codes. Without a key, anyone with a copy of the database tries them all in a moment. bcrypt makes each try slower, but a million tries is still small, and it costs CPU on every check. A key the database doesn't hold is what makes the stored hash useless on its own.
- **Verified flag in the token, not read from the database.** The queue join stays a Redis-only route. The cost: a token made before verifying keeps saying "not verified" until the page swaps in the new one.
- **Once per account, not a code on every join.** The owner's choice: verify before the rush, so the rush itself has no email step (and no wait for email to arrive).
- **Code in MongoDB, not Redis.** Redis is only for the queue, admissions and limits (CLAUDE.md). A verified account is account data.

## What can go wrong

- **Many accounts.** The raffle removes the advantage of arriving first, not the advantage of having many accounts: ten accounts get ten tickets. With real email, each account needs its own inbox, which is cheap to get. IRCTC's reported answer is identity (Aadhaar OTP), which this project does not have.
- **Demo mode proves nothing.** Anyone who can read the server log can verify any account, and nobody shows they own the address.
- **Changing `opensAt` after people joined.** Each API process keeps the opening time in memory for up to 5 s, so for a moment processes could disagree. Nobody is lost or counted twice (each join checks both the set and the queue), but who lands in the raffle could differ. It is meant to be set once, before anyone joins.
- **A huge pre-queue.** The write is one script with one `SISMEMBER` and one `ZADD` per user, and Redis does nothing else while it runs. How long that takes for 100,000 users was not measured.
- **The opener stops.** If the process running the admission loop dies, the pre-queue waits and nobody is let in until it restarts (the same as for admissions in stage 5).
- **Redis restarts before opening.** The pre-queue is lost and everyone must join again; seats are safe in MongoDB.
- **Old token.** A user who verified on another tab still has an old "not verified" token in this one until they log in again or the page swaps it in.
- **Codes asked for while Redis is down.** That limit lets requests through when Redis fails. Harmless in demo mode; with a real provider it could send more email than intended.

## Five likely interview questions

1. **Why shuffle at all? Isn't first come first served fair?** It is fair to whoever's request reaches the server first, which usually means a script. Before the opening nobody can book anyway, so the order of arrival in that window carries no merit. Shuffling it removes the reward for speed. After the opening, arrival order counts again.
2. **How do you make sure a user who joins exactly at the opening isn't lost or counted twice?** One clock decides: Redis's. Before the opening time a join goes into the set; from then on it never does, so the set the opener reads can't change. A user already in the set is told "opening" instead of being added again. The write checks the list matches the set exactly and does everything in one script. Two tests force joins between the read and the write, and race them against the opener; every user ends up with exactly one place.
3. **What's wrong with `array.sort(() => Math.random() - 0.5)`?** The comparator isn't consistent, so the result depends on the sort algorithm and is biased. Also `Math.random` isn't built to be unpredictable. Fisher-Yates with `crypto.randomInt` gives every order the same chance; a 60,000-run test checks it on three items.
4. **Why not store the code with SHA-256?** Only a million codes exist, so a leaked hash is reversed by trying them all. An HMAC needs the server's secret, which isn't in the database. The try limit stops guessing through the API: 5 tries out of a million codes, taken atomically so parallel guesses don't get extra.
5. **Does the email code stop bots?** It makes each account cost an inbox, and in demo mode not even that. It slows mass sign-ups a little; it does not stop someone with many inboxes. What it adds is a place to plug in a real identity check later.
