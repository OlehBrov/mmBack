const path = require("path");
const fs = require("fs/promises");
const { prisma } = require("../config/db/dbConfig");
const {
  ctrlWrapper,
  recipeReqCreator,
  preparePurchase,
  withResolvers,
  purchaseDbHandler,
  addProductTaxGroup,
} = require("../helpers");
const { json } = require("express");
const { addTerminalDataToDB } = require("../helpers/terminalDBHandler");
const fiscalPath = path.join(__dirname, "..", "data", "fiscalResponse.json");
const fiscalDataPath = path.join(__dirname, "..", "data", "fiscalData.json");
const { writer, setupPurchaseHandlers, interruptMsg } = require("../client");
const { saleCheck } = require("../api/fisclalApi");
const fakePurchaseProducts = require("../data/recipeRCpurchase.json");
const fakeBankResponse = require("../data/fakeTerminalResponse.json");
const { STORE_AUTH_ID } = process.env;
let { responseListeners } = require("../client");

const { eventEmitter } = require("../client");

const Promise = require("bluebird");
const { wsServer } = require("../socket/heartbeat");
const { stat } = require("fs");

Promise.config({
  cancellation: true,
});

const productsSell = async (req, res) => {
  console.log("productsSell req.body", req.body);
  if (!req.body || !req.body.cartProducts.length) {
    return res.status(400).json({
      message: "Failed to process the purchase",
      description: "No products to buy",
    });
  }

  eventEmitter.emit("sale-active");
  console.log("productsSell eventEmitter.emit sale-active");
  console.log("productsSell req.body", req.body);
  const purchaseProducts = req.body;
  const store = await prisma.Store.findFirst({
    where: { auth_id: STORE_AUTH_ID },
  });

  const withVATProducts = { ...purchaseProducts, cartProducts: [] };
  const noVATProducts = { ...purchaseProducts, cartProducts: [] };

  addProductTaxGroup(
    purchaseProducts.cartProducts,
    store,
    noVATProducts,
    withVATProducts,
  );

  if (
    !withVATProducts.cartProducts.length &&
    !noVATProducts.cartProducts.length
  ) {
    return res.status(400).json({
      message: "Failed to process the purchase",
      description: "No products to buy",
    });
  }

  let purchaseNoVAT, purchaseWithVAT;

  if (noVATProducts.cartProducts.length) {
    purchaseNoVAT = preparePurchase(
      noVATProducts,
      store.default_merchant,
      "noVat",
    );
  }

  if (withVATProducts.cartProducts.length && store.VAT_excise_merchant) {
    purchaseWithVAT = preparePurchase(
      withVATProducts,
      store.VAT_excise_merchant,
      "vat",
    );
  }

  if (!purchaseNoVAT && !purchaseWithVAT) {
    return res.status(400).json({
      message: "Failed to process the purchase",
      description: "Invalid sum",
    });
  }

  const fiscalResponse = {};

  // ✅ Matcher for terminal purchase/cancel
  const matcher = (msg) =>
    msg.method === "Purchase" || msg.method === "Interrupt";

  try {
    let responseNoVAT, responseWithVAT;

    if (purchaseNoVAT) {
      try {
        const dbCreateResult = await addTerminalDataToDB(purchaseNoVAT, {
          operation: "create",
          dbTransactionId: null,
          dbId: null,
        });
        await writer(purchaseNoVAT, matcher);
        let status;
        do {
          await new Promise((resolve) => setTimeout(resolve, 500));
          status = await writer(
            { method: "GetStatus" },
            (msg) => msg.method === "GetStatus",
          );
          console.log("GetStatus", status);
        } while (status.status !== "S00");

        const result = await writer(
          { method: "GetLastResult" },
          (msg) => msg.method === "GetLastResult",
        );
        await addTerminalDataToDB(result, {
          operation: "update",
          dbTransactionId: dbCreateResult.transaction_id,
          dbId: dbCreateResult.id,
        });
        console.log("GetLastResult", result);
        responseNoVAT = result;
        if (result.error) {
          throw new Error(result.errorDescription);
        }
      } catch (err) {
        eventEmitter.emit("sale-closed");
        console.log("❌ Terminal rejected:", err.message);
        return res.status(403).json({ errorDescription: err.message });
      }

      const toFiscalisationDataNoVat = recipeReqCreator(
        noVATProducts,
        responseNoVAT,
      );
      toFiscalisationDataNoVat.withVat = false;

      fiscalResponse.fiscalNoVAT = await saleCheck(toFiscalisationDataNoVat);

      if (responseNoVAT.method === "Purchase") {
        await purchaseDbHandler(
          noVATProducts,
          responseNoVAT,
          fiscalResponse.fiscalNoVAT,
        );
      }
    }

    if (purchaseWithVAT) {
      if (purchaseNoVAT) {
        wsServer.emit("secondPayment");
      }

      try {
        // Ack only — terminal accepted the Purchase command
        await writer(purchaseWithVAT, (msg) => msg.method === "Purchase");

        // Poll GetStatus until idle. Interrupt during polling means user cancelled —
        // writer throws, caught below as part-success.
        let vatStatus;
        do {
          await new Promise((resolve) => setTimeout(resolve, 500));
          vatStatus = await writer(
            { method: "GetStatus" },
            (msg) => msg.method === "GetStatus" || msg.method === "Interrupt",
          );
          console.log("GetStatus (VAT)", vatStatus);
          if (vatStatus.method === "Interrupt") {
            throw new Error(vatStatus.errorDescription || "Payment cancelled");
          }
        } while (vatStatus.status !== "S00");

        responseWithVAT = await writer(
          { method: "GetLastResult" },
          (msg) => msg.method === "GetLastResult",
        );
        console.log("GetLastResult (VAT)", responseWithVAT);
      } catch (err) {
        eventEmitter.emit("sale-closed");
        console.log("❌ VAT terminal rejected:", err.message);
        if (purchaseNoVAT) {
          return res.status(200).json({
            status: "part-success",
            fiscalResponse: { fiscalNoVAT: fiscalResponse.fiscalNoVAT },
            error: { target: "withVATProducts", description: err.message },
          });
        }
        return res.status(403).json({ errorDescription: err.message });
      }

      if (responseWithVAT.error) {
        eventEmitter.emit("sale-closed");
        return res.status(200).json({
          status: "part-success",
          fiscalResponse: {
            fiscalNoVAT: fiscalResponse.fiscalNoVAT,
          },
          error: {
            target: "withVATProducts",
            description: responseWithVAT.errorDescription,
          },
        });
      }

      const toFiscalisationDataWithVAT = recipeReqCreator(
        withVATProducts,
        responseWithVAT,
      );
      toFiscalisationDataWithVAT.withVat = true;

      fiscalResponse.fiscalWithVAT = await saleCheck(
        toFiscalisationDataWithVAT,
      );

      if (responseWithVAT.method === "Purchase") {
        await purchaseDbHandler(
          withVATProducts,
          responseWithVAT,
          fiscalResponse.fiscalWithVAT,
        );
      }
    }

    eventEmitter.emit("sale-closed");
    return res.status(200).json({
      status: "success",
      fiscalResponse,
    });
  } catch (error) {
    eventEmitter.emit("sale-closed");
    console.error("❌ Unexpected purchase error:", error);
    return res.status(500).json({
      errorDescription: "Unexpected error during purchase",
    });
  }
};

let saleInProgress = false;
eventEmitter.on("sale-active", () => {
  console.log("SET sale-active");
  saleInProgress = true;
});
eventEmitter.on("sale-closed", () => {
  console.log("SET sale-closed");
  saleInProgress = false;
});
const cancelSell = async (req, res) => {
  console.log("cancelSell saleInProgress", saleInProgress);
  if (!saleInProgress) {
    console.log("in if !saleInProgress", !saleInProgress);
    return res.status(403).json({
      message: "No active terminal connection",
    });
  }

  cancelRequested = true;

  const matcher = (msg) => msg?.method === "Interrupt";

  let response;

  try {
    response = await writer(interruptMsg, matcher, 10000).catch((err) => {
      console.warn("Failed to send interruptMsg:", err.message);
    });
    console.log("cancelSell response", response);
    return res.status(200).json({ message: "Interrupt sent to terminal" }); // pass matcher
  } catch (error) {
    console.error("Promise was rejected due to:", error.message);
    return res.status(500).json({
      message: "Cancellation failed",
      description: error.message,
    });
  }
};

module.exports = {
  productsSell: ctrlWrapper(productsSell),
  cancelSell: ctrlWrapper(cancelSell),
};
