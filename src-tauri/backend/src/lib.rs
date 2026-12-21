//! Firn AI's backend: the watchlist and its price feeds, the portfolio,
//! the paper-only order guard, Claude and the DayTrader. The Tauri shell
//! calls it through `Backend::call`, with the method names of `window.api`.

pub mod accountlog;
pub mod backend;
pub mod activity;
pub mod claude;
pub mod csv;
pub mod daytrader;
pub mod feed;
pub mod history;
pub mod manager;
pub mod options;
pub mod portfolio;
pub mod scanner;
pub mod scout;
pub mod sessions;
pub mod stock;
pub mod storage;
pub mod summary;
pub mod symbol;
pub mod text;
pub mod trading;
pub mod tz;
pub mod util;
