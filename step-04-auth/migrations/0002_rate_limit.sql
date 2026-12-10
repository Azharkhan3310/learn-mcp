-- Counters for Better Auth's rate limits (rateLimit.storage: "database").
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
