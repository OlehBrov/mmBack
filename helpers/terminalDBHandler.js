const { prisma } = require("../config/db/dbConfig");
const { v4: uuidv4 } = require("uuid");

const parseTerminalDateTime = (dateStr, timeStr) => {
  if (!dateStr || !timeStr) return null;

  // Expecting date like "DD/MM/YYYY" (or possibly MM/DD/YYYY).
  const dateParts = dateStr.split("/");
  if (dateParts.length !== 3) {
    // Fallback: try ISO combine
    const iso = `${dateStr}T${timeStr}`;
    const parsedIso = new Date(iso);
    return isNaN(parsedIso) ? null : parsedIso;
  }

  let day = parseInt(dateParts[0], 10);
  let month = parseInt(dateParts[1], 10);
  const year = parseInt(dateParts[2], 10);

  // Heuristic: if day > 12 then format is DD/MM/YYYY; otherwise assume DD/MM/YYYY by default.
  // If month > 12, swap (handle malformed order).
  if (month > 12 && day <= 12) {
    const tmp = day;
    day = month;
    month = tmp;
  }

  const timeParts = timeStr.split(":").map((s) => parseInt(s, 10) || 0);
  const hour = timeParts[0] || 0;
  const minute = timeParts[1] || 0;
  const second = timeParts[2] || 0;

  const dt = new Date(year, month - 1, day, hour, minute, second);
  return isNaN(dt) ? null : dt;
};

const addTerminalDataToDB = async (
  terminalData,
  { operation, dbTransactionId, dbId },
) => {
  if (operation === "create") {
    const transactionId = uuidv4();
    const res = await prisma.TerminalOperations.create({
      data: {
        operation_type: terminalData?.method || "Unknown",
        amount: Number(terminalData?.params?.transAmount) || 0,
        merchant: terminalData?.params?.merchantId || "Unknown",
        currency: terminalData?.params?.transCurrency || "Unknown",
        transaction_id: transactionId,
        created_at: new Date(),
        updated_at: new Date(),
      },
    });
    console.log("Terminal data added to the database:", res);
    return res;
  } else if (operation === "update") {
    const operDate = terminalData?.params?.date;
    const operTime = terminalData?.params?.time;

    const operDateTime = parseTerminalDateTime(operDate, operTime);
    const res = await prisma.TerminalOperations.update({
      where: { id: dbId },
      data: {
        operation_date_time: operDateTime,
        rrn: terminalData?.params?.rrn || null,
        card_pan: terminalData?.params?.pan || null,
        error_message: terminalData?.errorDescription || null,
        updated_at: new Date(),
      },
    });
    console.log("Terminal data updated in the database:", res);
    return res;
  }
  console.log("Adding terminal data to the database:", terminalData);
  // Here you would typically make an API call to your backend to save the data
};

module.exports = {
  addTerminalDataToDB,
};
