import json, yfinance as yf, pandas as pd
def save(df, path):
    df = df.copy()
    df.columns = [c[0] if isinstance(c, tuple) else c for c in df.columns]
    df = df.tz_convert("UTC") if df.index.tz is not None else df.tz_localize("UTC")
    rows = [[int(i.timestamp()), round(float(r.Open),2), round(float(r.High),2), round(float(r.Low),2), round(float(r.Close),2), float(r.Volume)] for i, r in df.iterrows() if pd.notna(r.Open)]
    json.dump(rows, open(path, "w"))
    print(path, len(rows), pd.to_datetime(rows[0][0], unit="s"), pd.to_datetime(rows[-1][0], unit="s"))
save(yf.download("NQ=F", period="45d", interval="5m", prepost=True, progress=False, auto_adjust=False), "live/nq5.json")
save(yf.download("NQ=F", period="45d", interval="15m", prepost=True, progress=False, auto_adjust=False), "live/nq15.json")
# Strat Claude 2 is defined on 3-minute candles: Yahoo has no 3-min feed, so we build 3-min candles from 1-min ones
m1 = yf.download("NQ=F", period="7d", interval="1m", prepost=True, progress=False, auto_adjust=False)
m1.columns = [c[0] if isinstance(c, tuple) else c for c in m1.columns]
m1 = m1.tz_convert("UTC") if m1.index.tz is not None else m1.tz_localize("UTC")
m3 = m1.resample("3min").agg({"Open": "first", "High": "max", "Low": "min", "Close": "last", "Volume": "sum"}).dropna(subset=["Open"])
save(m3, "live/nq3.json")
