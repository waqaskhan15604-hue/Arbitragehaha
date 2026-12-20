
const FEE_RATE = 0.001; // 0.1% per trade
const MIN_CYCLE_LENGTH = 3;
const MAX_CYCLE_LENGTH = 6;
const MAX_PATHS = 300000;
const MAX_RESULTS = 100;

async function fetchBinance(path) {
  const hosts = [
    "https://data-api.binance.vision",
    "https://api.binance.com"
  ];

  let lastError;

  for (const host of hosts) {
    try {
      const response = await fetch(host + path, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15000)
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    "Binance API unavailable: " + lastError.message
  );
}

function buildMarketGraph(exchangeInfo, tickers) {
  const tickerMap = new Map();

  for (const ticker of tickers) {
    tickerMap.set(ticker.symbol, ticker);
  }

  const graph = new Map();
  let activePairs = 0;

  function addEdge(from, edge) {
    if (!graph.has(from)) {
      graph.set(from, []);
    }

    graph.get(from).push(edge);
  }

  for (const market of exchangeInfo.symbols || []) {
    if (
      market.status !== "TRADING" ||
      market.isSpotTradingAllowed === false
    ) {
      continue;
    }

    const ticker = tickerMap.get(market.symbol);
    if (!ticker) continue;

    const bid = Number(ticker.bidPrice);
    const ask = Number(ticker.askPrice);
    const bidQty = Number(ticker.bidQty);
    const askQty = Number(ticker.askQty);

    if (
      !Number.isFinite(bid) ||
      !Number.isFinite(ask) ||
      bid <= 0 ||
      ask <= 0 ||
      bidQty <= 0 ||
      askQty <= 0
    ) {
      continue;
    }

    const base = market.baseAsset;
    const quote = market.quoteAsset;

    activePairs++;

    // Sell base asset and receive quote asset.
    addEdge(base, {
      from: base,
      to: quote,
      symbol: market.symbol,
      side: "SELL",
      price: bid,
      maxInput: bidQty
    });

    // Spend quote asset and receive base asset.
    addEdge(quote, {
      from: quote,
      to: base,
      symbol: market.symbol,
      side: "BUY",
      price: ask,
      maxInput: ask * askQty
    });
  }

  return { graph, activePairs };
}

function simulateCycle(cycle, startingAmount, feeRate) {
  let amount = startingAmount;
  const legs = [];

  for (const edge of cycle) {
    // Check available quantity at the best order-book price.
    if (amount > edge.maxInput) {
      return null;
    }

    const input = amount;

    if (edge.side === "SELL") {
      amount = input * edge.price;
    } else {
      amount = input / edge.price;
    }

    // Deduct taker trading fee.
    amount *= (1 - feeRate);

    if (!Number.isFinite(amount) || amount <= 0) {
      return null;
    }

    legs.push({
      pair: edge.symbol,
      action: edge.side,
      from: edge.from,
      to: edge.to,
      price: edge.price,
      input: Number(input.toFixed(10)),
      output: Number(amount.toFixed(10)),
      availableInput: edge.maxInput
    });
  }

  const profit = amount - startingAmount;
  const profitPercent = (profit / startingAmount) * 100;

  if (profit <= 0) {
    return null;
  }

  return {
    startAmount: startingAmount,
    finalAmount: amount,
    profit,
    profitPercent,
    legs
  };
}

function findCycles(graph, startingAmount, feeRate) {
  const opportunities = [];
  let exploredPaths = 0;
  let truncated = false;

  const start = "USDT";
  const visited = new Set([start]);
  const path = [];

  function dfs(current) {
    if (exploredPaths >= MAX_PATHS) {
      truncated = true;
      return;
    }

    if (path.length >= MAX_CYCLE_LENGTH) {
      return;
    }

    const edges = graph.get(current) || [];

    for (const edge of edges) {
      if (exploredPaths >= MAX_PATHS) {
        truncated = true;
        return;
      }

      if (edge.to === start) {
        if (
          path.length + 1 < MIN_CYCLE_LENGTH ||
          path.length + 1 > MAX_CYCLE_LENGTH
        ) {
          continue;
        }

        exploredPaths++;

        const cycle = [...path, edge];

        const result = simulateCycle(
          cycle,
          startingAmount,
          feeRate
        );

        if (result) {
          opportunities.push({
            route: [start, ...cycle.map(x => x.to)].join(" → "),
            pairCount: cycle.length,
            ...result
          });
        }

        continue;
      }

      if (visited.has(edge.to)) continue;

      exploredPaths++;
      visited.add(edge.to);
      path.push(edge);

      dfs(edge.to);

      path.pop();
      visited.delete(edge.to);
    }
  }

  dfs(start);

  opportunities.sort(
    (a, b) => b.profitPercent - a.profitPercent
  );

  return {
    opportunities: opportunities.slice(0, MAX_RESULTS),
    exploredPaths,
    truncated
  };
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({
      error: "GET method required"
    });
  }

  try {
    const amount = Number(req.query.amount || 100);
    const feeRate = Number(req.query.fee || FEE_RATE);

    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      amount > 1000000
    ) {
      return res.status(400).json({
        error: "Invalid starting amount"
      });
    }

    if (
      !Number.isFinite(feeRate) ||
      feeRate < 0 ||
      feeRate >= 0.1
    ) {
      return res.status(400).json({
        error: "Invalid fee rate"
      });
    }

    const [exchangeInfo, tickers] = await Promise.all([
      fetchBinance("/api/v3/exchangeInfo"),
      fetchBinance("/api/v3/ticker/bookTicker")
    ]);

    const { graph, activePairs } = buildMarketGraph(
      exchangeInfo,
      tickers
    );

    const scan = findCycles(
      graph,
      amount,
      feeRate
    );

    return res.status(200).json({
      success: true,
      exchange: "Binance Spot",
      strategy: "Multi-Pair Order-Book Arbitrage",
      startingCurrency: "USDT",
      startingAmount: amount,
      tradingFeePercent: feeRate * 100,
      minimumPairs: MIN_CYCLE_LENGTH,
      maximumPairs: MAX_CYCLE_LENGTH,
      activePairs,
      exploredPaths: scan.exploredPaths,
      truncated: scan.truncated,
      opportunityCount: scan.opportunities.length,
      opportunities: scan.opportunities,
      priceSource: "Live Binance best bid/ask",
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
