import express from "express";
import { Server } from "socket.io";
import { createServer } from "http";
import cors from "cors";
import { registerCallSignaling } from "./signaling.js";

const app = express();
const server = createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    credentials: true,
    methods: ["GET", "POST"],
  },
});

app.use(cors());

const PORT = process.env.PORT || 5000;

app.get("/", (req, res) => {
  res.send("Server is running.");
});

registerCallSignaling(io);

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
