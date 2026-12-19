import express from "express";
import { bootstrap } from "../middleware/auth.js";

const router = express.Router();
router.post("/ensure", bootstrap);
export default router;
