const net = require("net");
const { CLIENT_HOST, CLIENT_PORT } = process.env;
// const { disconnectDB } = require("./config/connectDB");
const EventEmitter = require("events");
// Lazy-require `wsServer` to avoid circular dependency with socket/heartbeat
const { get } = require("http");

const eventEmitter = new EventEmitter();

let accumulatedBuffer = Buffer.alloc(0);
const responseListeners = new Set();

let cancelRequested = false;
let reconnectInterval = null;
let isReconnecting = false;
const forPing = {
  method: "PingDevice",
  step: 0,
};
let saleInProgress = false;
const forIdentify = {
  method: "ServiceMessage",
  step: 0,
  params: { msgType: "identify" },
};

// const interruptMsg = {
//   method: "ServiceMessage",
//   step: 0,
//   params: {
//     msgType: "interrupt",
//   },
// };
const interruptMsg = {
  method: "Interrupt",
};

let terminalStatus = "offline";
let pingInterval = null;
let resolvePurchase = () => {};
let rejectPurchase = () => {};
let isHandled = false;

// Use STX + 2-byte length (big-endian) + DATA + LRC framing
const USE_STX_FRAMING = true;

function buildFramedMessage(jsonString) {
  const dataBuf = Buffer.from(jsonString, "utf8");
  const len = dataBuf.length;
  const stx = Buffer.from([0x02]);
  // Use 4-byte header: 0x66, version(0x01), LEN_HIGH, LEN_LOW
  const header = Buffer.from([0x66, 0x01, (len >> 8) & 0xff, len & 0xff]);

  // Compute LRC as XOR of all DATA bytes only (exclude STX and header)
  // This matches the receiver which validates XOR over the DATA block.
  let lrc = 0;
  for (const b of dataBuf) {
    lrc ^= b;
  }
  lrc &= 0xff;

  const framed = Buffer.concat([
    stx,
    header,
    dataBuf,
    Buffer.from([lrc & 0xff]),
  ]);
  return framed;
}

function writeRaw(buffer, cb) {
  try {
    console.log("OUT >>>", buffer.toString("hex"));
  } catch (e) {
    console.log("OUT >>> <unprintable>");
  }
  return client.write(buffer, cb);
}

const setupPurchaseHandlers = (resolve, reject) => {
  isHandled = false;

  resolvePurchase = (response) => {
    if (!isHandled) {
      isHandled = true;
      resolve(response);
    }
  };

  rejectPurchase = (error) => {
    if (!isHandled) {
      isHandled = true;
      reject(error);
    }
  };
};
console.log("CLIENT_HOST", CLIENT_HOST);
console.log("CLIENT_PORT", CLIENT_PORT);

const client = net.createConnection(
  { port: CLIENT_PORT, host: CLIENT_HOST },
  () => {
    console.log("Connected to PAX A930 on ping");
    // sendHandshake(forPing);
    // sendHandshake(forIdentify); // Identification message
  },
);
console.log("TCP client created, attempting to connect...", client);
client.on("connect", async () => {
  console.log("client on connect");
  // perform a handshake/ping first — schedule for next tick so `sendHandshake` is defined
  setImmediate(async () => {
    try {
      await sendHandshake(forPing);
    } catch (err) {
      console.warn(
        "sendHandshake(forPing) failed:",
        err && err.message ? err.message : err,
      );
    }
  });

  // try {
  //   await getTerminalStatus();
  // } catch (err) {
  //   console.warn(
  //     "getTerminalStatus failed:",
  //     err && err.message ? err.message : err,
  //   );
  // }

  // try {
  //   broadcastTerminalStatus();
  // } catch (err) {
  //   console.warn(
  //     "broadcastTerminalStatus failed:",
  //     err && err.message ? err.message : err,
  //   );
  // }
});
// Step 3: Handle the disconnect event
client.on("close", (had_error) => {
  if (had_error) {
    console.log("Connection closed due to an error.");
    terminalStatus = "offline";
    broadcastTerminalStatus();
    reconnect();
  }
  // else {
  //   console.log("Connection closed cleanly.");
  //   // terminalStatus = "offline";
  //   broadcastTerminalStatus();
  //   reconnect();
  // }
});

// client.on("data", (data) => {
//   accumulatedBuffer = Buffer.concat([accumulatedBuffer, data]);

//   let endIdx;
//   while ((endIdx = accumulatedBuffer.indexOf(0x00)) !== -1) {
//     let message = accumulatedBuffer.subarray(0, endIdx); // Extract message up to delimiter
//     accumulatedBuffer = accumulatedBuffer.subarray(endIdx + 1); // Remove the processed message from buffer

//     processMessage(message);
//   }
// });
// client.on("data", (data) => {
//   accumulatedBuffer = Buffer.concat([accumulatedBuffer, data]);

//   let endIdx;
//   while ((endIdx = accumulatedBuffer.indexOf(0x00)) !== -1) {
//     let message = accumulatedBuffer.subarray(0, endIdx);
//     accumulatedBuffer = accumulatedBuffer.subarray(endIdx + 1);

//     try {
//       const json = JSON.parse(message.toString());
//       console.log("client.on json", json);

//       let matched = false;

//       for (const listener of responseListeners) {
//         if (listener.matcher(json)) {
//           responseListeners.delete(listener);
//           clearTimeout(listener.timeoutId); // Optional if you add timeout inside writer
//           if (json.error) {
//             listener.reject(
//               new Error(json.errorDescription || "Terminal returned an error")
//             );
//           } else {
//             listener.resolve(json);
//           }
//           matched = true;
//           break;
//         }
//       }

//       if (!matched) {
//         // This is a non-awaited response (ex: cancel, ping, etc.)
//         processMessage(json);
//       }
//     } catch (err) {
//       console.error("Failed to parse TCP message:", err.message);
//     }
//   }
// });
//UP with timeout
client.on("data", (data) => {
  try {
    console.log("IN  <<<", data.toString("hex"));
  } catch (e) {
    console.log("IN  <<< <unprintable>");
  }
  accumulatedBuffer = Buffer.concat([accumulatedBuffer, data]);
  if (USE_STX_FRAMING) {
    // Frame format: STX(0x02) + LEN(2 bytes BE) + DATA(len bytes) + LRC(1 byte)
    while (true) {
      if (accumulatedBuffer.length < 4) break; // need at least STX+LEN+LRC

      // Find STX at buffer start; if not at start, drop until first STX
      const stxIdx = accumulatedBuffer.indexOf(0x02);
      if (stxIdx === -1) {
        // no STX, discard buffer
        accumulatedBuffer = Buffer.alloc(0);
        break;
      }
      if (stxIdx > 0) {
        accumulatedBuffer = accumulatedBuffer.subarray(stxIdx);
        if (accumulatedBuffer.length < 4) break;
      }

      // Determine header layout. Some terminals use a 4-byte header
      // starting with 0x66,0x01 and then a 2-byte length. Others use 2-byte length directly.
      let headerLen = 2;
      let len = 0;
      if (accumulatedBuffer[1] === 0x66) {
        // header format: 0x66, version, LEN_HIGH, LEN_LOW
        if (accumulatedBuffer.length < 4) break; // need full header
        headerLen = 4;
        len = accumulatedBuffer.readUInt16BE(3);
      } else {
        len = accumulatedBuffer.readUInt16BE(1);
      }

      const frameTotal = 1 + headerLen + len + 1; // STX + HEADER + DATA + LRC

      if (accumulatedBuffer.length < frameTotal) break; // wait for full frame

      const dataStart = 1 + headerLen;
      const dataBuf = accumulatedBuffer.subarray(dataStart, dataStart + len);
      const lrc = accumulatedBuffer[dataStart + len];

      // Validate LRC (XOR of DATA)
      let calc = 0;
      for (let i = 0; i < dataBuf.length; i++) calc ^= dataBuf[i];

      if ((calc & 0xff) !== (lrc & 0xff)) {
        console.warn(
          "LRC mismatch: expected",
          lrc.toString(16),
          "got",
          (calc & 0xff).toString(16),
        );
        // drop this STX and retry
        accumulatedBuffer = accumulatedBuffer.subarray(1);
        continue;
      }

      // Parse JSON data
      try {
        const parsed = JSON.parse(dataBuf.toString("utf8"));
        console.log("client.on json", parsed);

        let matched = false;
        for (const listener of responseListeners) {
          try {
            if (listener.matcher(parsed)) {
              if (parsed.error || parsed.method === "Interrupt") {
                if (typeof listener.reject === "function")
                  listener.reject(
                    new Error(parsed.errorDescription || "Operation cancelled"),
                  );
                else
                  reject(
                    new Error(parsed.errorDescription || "Operation cancelled"),
                  );
              } else {
                if (typeof listener.resolve === "function")
                  listener.resolve(parsed);
              }
              matched = true;
              responseListeners.delete(listener);
              break;
            }
          } catch (e) {
            console.error("Listener error:", e);
          }
        }

        if (!matched) processMessage(parsed);
      } catch (err) {
        console.error("❌ Failed to parse TCP message:", err.message);
      }

      // consume frame
      accumulatedBuffer = accumulatedBuffer.subarray(frameTotal);
    }
  } else {
    // legacy null-delimited parsing
    let endIdx;
    while ((endIdx = accumulatedBuffer.indexOf(0x00)) !== -1) {
      const message = accumulatedBuffer.subarray(0, endIdx);
      accumulatedBuffer = accumulatedBuffer.subarray(endIdx + 1);

      try {
        const parsed = JSON.parse(message.toString());
        console.log("client.on json", parsed);

        let matched = false;
        for (const listener of responseListeners) {
          if (listener.matcher(parsed)) {
            if (parsed.error || parsed.method === "Interrupt") {
              listener.reject(
                new Error(parsed.errorDescription || "Operation cancelled"),
              );
            } else {
              listener.resolve(parsed);
            }
            matched = true;
            responseListeners.delete(listener);
            break;
          }
        }

        if (!matched) processMessage(parsed);
      } catch (err) {
        console.error("❌ Failed to parse TCP message:", err.message);
      }
    }
  }
});

client.on("error", (err) => {
  console.log("client on error", err);
  console.error("TCP error:", err.message);
  if (err.code === "ECONNRESET" || err.code === "ECONNREFUSED") {
    terminalStatus = "offline";
    broadcastTerminalStatus();
    reconnect();
  }
});
// }
// const processMessage = (message) => {
//   try {
//     const response = JSON.parse(message.toString());

//     if (response.params?.msgType === "interruptTransmitted") {
//       console.warn("❌ Terminal interrupted transaction (user cancel)");
//       eventEmitter.emit("cancelPurchase");

//       rejectPurchase(
//         new Error(response.errorDescription || "Purchase cancelled")
//       );
//       return;
//     }

//     if (response.method === "Purchase" && !response.error) {
//       resolvePurchase(response);
//     } else if (response.error) {
//       rejectPurchase(
//         new Error(response.errorDescription || "Error from terminal")
//       );
//     }
//   } catch (err) {
//     console.error("Failed to parse message in processMessage:", err.message);
//     rejectPurchase(new Error("Invalid terminal response"));
//   }
// };
const processMessage = (message) => {
  console.log("processMessage message", message);
  try {
    // const response = JSON.parse(message.toString());

    if (message.method === "Interrupt") {
      console.warn("❌ Terminal interrupted transaction (user cancel)");
      eventEmitter.emit("cancelPurchase");
    } else {
      console.warn("📨 Unmatched response:", message);
    }
  } catch (err) {
    console.error("Failed to parse message in processMessage:", err);
  }
};

function reconnect() {
  if (isReconnecting) return;
  isReconnecting = true;
  console.log("Attempting to reconnect...");

  reconnectInterval = setInterval(() => {
    if (!client.connecting) {
      // Check if the client is already attempting to connect
      console.log("Trying to reconnect to the terminal...");
      client.connect(CLIENT_PORT, CLIENT_HOST, () => {
        console.log("Reconnected to VERIFONE terminal");

        // sendHandshake(forPing);
        // clearReconnection();
        // getTerminalStatus();
        // sendHandshake(forPing).catch((err) => {
        //   console.error(
        //     "reconnect sendHandshake forPing failed:",
        //     err.message || err,
        //   );
        // });
        // sendHandshake(forIdentify).catch((err) => {
        //   console.error(
        //     "reconnect sendHandshake forIdentify failed:",
        //     err.message || err,
        //   );
        // });
        // pingTerminal();
      });
    }
  }, 30000);
}

function clearReconnection() {
  if (reconnectInterval) {
    clearInterval(reconnectInterval);
    reconnectInterval = null;
    isReconnecting = false;
  }
}

const sendHandshake = (msg) => {
  const messageString = JSON.stringify(msg);
  const messageBuffer = USE_STX_FRAMING
    ? buildFramedMessage(messageString)
    : Buffer.from(`\x00${messageString}\x00`, "utf8");
  console.log("sendHandshake msg", msg);
  console.log("sendHandshake messageBuffer", messageBuffer);
  return new Promise((resolve, reject) => {
    let isResolved = false;

    const timeout = setTimeout(() => {
      responseListeners.delete(listener);
      terminalStatus = "offline";
      broadcastTerminalStatus();
      try {
        if (typeof listener?.reject === "function") {
          listener.reject(new Error("⏳ Timeout: No response from terminal"));
        } else {
          reject(new Error("⏳ Timeout: No response from terminal"));
        }
      } catch (e) {
        try {
          reject(new Error("⏳ Timeout: No response from terminal"));
        } catch (err) {
          console.error("Failed to reject sendHandshake timeout:", err);
        }
      }
    }, 5000);

    const listener = {
      matcher: (data) =>
        data?.method === msg.method && // match on method: e.g., PingDevice or ServiceMessage
        (msg.params?.msgType
          ? data?.params?.msgType === msg.params?.msgType // match msgType if present
          : true),
      resolve: (response) => {
        clearTimeout(timeout);
        terminalStatus = "online";
        broadcastTerminalStatus();
        responseListeners.delete(listener);
        resolve({
          success: true,
          response,
        });
      },
      reject: (error) => {
        clearTimeout(timeout);
        terminalStatus = "offline";
        broadcastTerminalStatus();
        responseListeners.delete(listener);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    };

    responseListeners.add(listener);

    writeRaw(messageBuffer, (err) => {
      if (err && !isResolved) {
        clearTimeout(timeout);
        responseListeners.delete(listener);
        terminalStatus = "offline";
        broadcastTerminalStatus();
        reject(new Error(`❌ Write error: ${err.message}`));
      }
    });
  });
};

const getTerminalStatus = () => {
  console.log("getTerminalStatus");
  return new Promise((resolve, reject) => {
    const msg = {
      method: "GetStatus",
    };

    const message = USE_STX_FRAMING
      ? buildFramedMessage(JSON.stringify(msg))
      : Buffer.from(`\x00${JSON.stringify(msg)}\x00`, "utf8");

    const timeout = setTimeout(() => {
      responseListeners.delete(listener);
      reject(new Error("Timeout waiting for terminal status"));
    }, 10000);

    const listener = {
      matcher: (data) => data?.method === "GetStatus",
      resolve: (response) => {
        clearTimeout(timeout);
        resolve({
          success: true,
          response,
        });
      },
    };

    responseListeners.add(listener);

    writeRaw(message, (err) => {
      if (err) {
        responseListeners.delete(listener);
        clearTimeout(timeout);
        return reject(err);
      }
    });
  });
};

const sendGetMerchants = () => {
  return new Promise((resolve, reject) => {
    const msg = {
      method: "GetMerchantListDetailed",
      // step: 0,
      // params: {
      //   msgType: "getMerchantList",
      // },
    };

    const message = USE_STX_FRAMING
      ? buildFramedMessage(JSON.stringify(msg))
      : Buffer.from(`\x00${JSON.stringify(msg)}\x00`, "utf8");

    const timeout = setTimeout(() => {
      responseListeners.delete(listener);
      reject(new Error("Timeout waiting for merchant list"));
    }, 5000);

    const listener = {
      matcher: (data) =>
        data?.method === "GetMerchantListDetailed" && !data.error,
      resolve: (response) => {
        clearTimeout(timeout);
        resolve({
          success: true,
          response,
        });
      },
    };

    responseListeners.add(listener);

    writeRaw(message, (err) => {
      if (err) {
        responseListeners.delete(listener);
        clearTimeout(timeout);
        return reject(err);
      }
    });
  });
};

// const writer = (writeData, timeout = 10000) => {
//   return new Promise((resolve, reject) => {
//     let stringWriteData = JSON.stringify(writeData) + "\x00";

//     const timer = setTimeout(() => {
//       client.destroy();
//       reject(
//         new Error(
//           "Timeout: Data could not be written within the specified time"
//         )
//       );
//     }, timeout);

//     client.write(stringWriteData, (err) => {
//       clearTimeout(timer);
//       if (err) {
//         client.destroy();
//         reject(new Error("Error sending purchase data: " + err.message));
//       } else {
//         console.log("Writer Purchase data sent", writeData);
//         resolve(); // Resolve promise without data, wait for response in the event listener
//       }
//     });
//   });
// };

// const paymentTimer = (payTimeout = 30) => {
//   let jsonInterruptMsg = JSON.stringify(interruptMsg);

//   jsonInterruptMsg += "\x00";
//   payTimer = setTimeout(() => {
//     client.write(jsonInterruptMsg, (err) => {
//       if (err) {
//         console.error("Error sending jsonInterruptMsg:", err);
//         client.destroy(); // Close the connection
//       } else console.log("jsonInterruptMsg sent", jsonInterruptMsg);
//     });
//   }, payTimeout * 1000);
// };
// const writer = (writeData, timeout = 60000) => {
//   return new Promise((resolve, reject) => {
//     const messageString = JSON.stringify(writeData) + "\x00";

//     const timeoutId = setTimeout(() => {
//       responseListeners.delete(listener);
//       reject(new Error("Timeout: No response from terminal"));
//     }, timeout);

//     const listener = {
//       matcher: (response) =>
//         response.method === "Purchase" &&
//         !response.error &&
//         response.params?.trnStatus === "1", // Ensure it's a completed transaction
//       resolve: (response) => {
//         clearTimeout(timeoutId);
//         responseListeners.delete(listener);
//         resolve(response);
//       },
//       reject: (error) => {
//         clearTimeout(timeoutId);
//         responseListeners.delete(listener);
//         reject(error);
//       },
//       timeoutId,
//     };

//     responseListeners.add(listener);

//     client.write(messageString, (err) => {
//       if (err) {
//         clearTimeout(timeoutId);
//         responseListeners.delete(listener);
//         reject(new Error("Failed to send data: " + err.message));
//       } else {
//         console.log("✅ Purchase data sent to terminal");
//       }
//     });
//   });
// };

const writer = (dataToSend, matcher, timeout = 60000) => {
  const json = JSON.stringify(dataToSend);
  const messageBuffer = USE_STX_FRAMING
    ? buildFramedMessage(json)
    : Buffer.from(json + "\x00", "utf8");

  return new Promise((resolve, reject) => {
    const listener = {
      matcher,
      resolve: (msg) => {
        clearTimeout(timer);
        responseListeners.delete(listener);
        resolve(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        responseListeners.delete(listener);
        reject(err);
      },
    };

    responseListeners.add(listener);

    const timer = setTimeout(() => {
      responseListeners.delete(listener);
      reject(new Error("Timeout waiting for terminal response"));
    }, timeout);

    writeRaw(messageBuffer, (err) => {
      if (err) {
        clearTimeout(timer);
        responseListeners.delete(listener);
        reject(new Error("Failed to send data to terminal"));
      } else {
        console.log("✅ Purchase data sent to terminal");
      }
    });
  });
};

process.on("SIGINT", async () => {
  console.log("Shutting down server...");

  await closeAll();

  setTimeout(() => {
    console.log("Exiting process ...");
    process.exit(0);
  }, 3000);
});

const closeAll = async () => {
  console.log("Shutting down server...");
  // await disconnectDB();
  if (client) {
    await client.end((err) => {
      if (err) {
        console.error("Error closing client:", err);
      } else {
        console.log("Gracefully disconnected from PAX A930.");
      }
      client.destroy();
    });
  }
  setTimeout(() => {
    console.log("Exiting process...");
    process.exit(0);
  });
};
const broadcastTerminalStatus = () => {
  // require lazily to prevent circular dependency issues
  try {
    const { wsServer } = require("./socket/heartbeat");
    if (wsServer && typeof wsServer.emit === "function") {
      wsServer.emit("terminal-status", { status: terminalStatus });
    }
  } catch (err) {
    console.warn(
      "broadcastTerminalStatus: failed to emit terminal-status:",
      err && err.message ? err.message : err,
    );
  }
};
eventEmitter.on("sale-active", () => {
  console.log("sale-active");
  saleInProgress = true;
});
eventEmitter.on("sale-closed", () => {
  console.log("sale-closed");
  saleInProgress = false;
});

// const pingTerminal = () => {
//   console.log("func pingTerminal");
//   console.log("saleInProgress", saleInProgress);

//   if (saleInProgress) {
//     if (pingInterval) {
//       clearInterval(pingInterval);
//       pingInterval = null;
//     }
//     return;
//   }

//   if (pingInterval) clearInterval(pingInterval);

//   pingInterval = setInterval(async () => {
//     if (saleInProgress) {
//       console.log("Sale started during ping interval — stopping ping...");
//       clearInterval(pingInterval);
//       pingInterval = null;
//       return;
//     }

//     try {
//       console.log("Sending Ping to terminal...");
//       await sendHandshake(forPing);
//       console.log("Terminal is online");
//     } catch (err) {
//       console.error("Terminal is offline or not responding:", err.message);
//     }
//   }, 60000);
// };

module.exports = {
  writer,
  setupPurchaseHandlers,
  interruptMsg,
  cancelRequested,
  eventEmitter,
  sendHandshake,
  // getTerminalStatus,
  sendGetMerchants,
  responseListeners,
};
