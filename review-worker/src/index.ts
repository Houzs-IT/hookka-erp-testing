// The store-review copy (docs/STORE-REVIEW-COPY.md): the same app as the live
// site, in its own process, on a database login that sees only the review
// schema. It has no public address; the live site's Pages Function hands it the
// reviewer's requests through the REVIEW_APP service binding.
import app from "../../src/api/worker";
import { reviewHandler } from "../../src/api/lib/review-app";

export default { fetch: reviewHandler(app) };
