import { handler, setCookie } from "../_lib.js";
export default handler(async (req, res) => { setCookie(res, "mm_session", "", 0); res.redirect(302, "/"); });
