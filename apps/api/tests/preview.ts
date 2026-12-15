import { fixture } from "./fixture";
import { createApp } from "../src/index";
fixture().then((f) =>
  createApp(f.pool).listen(4001, "127.0.0.1", () =>
    console.log("Isolated audit preview ready on port 4001"),
  ),
);
