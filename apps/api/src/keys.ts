import { findApiKey, type Db } from "@noderune/db";
import { sha256, type AppContext } from "./http.js";

const KEY = /^Bearer (ndr_[A-Za-z0-9_-]{43})$/;

/** The account behind the API key of a request, or null when the key is missing, wrong or switched off. */
export async function keyOf(c: AppContext, db: Db) {
  const key = KEY.exec(c.req.header("authorization") ?? "")?.[1];
  return key ? findApiKey(db, sha256(key)) : null;
}
