//! 抗「锁中毒」的锁。
//!
//! Rust 的 `Mutex` 在持锁线程 panic 后会被标记为 poisoned，
//! 之后每次 `lock()` 都返回 `Err`，而 `lock().unwrap()` 会**再次 panic** ——
//! 一个局部 panic 就能让整个应用连锁崩掉（GUI 程序 = 用户只看到「闪退」）。
//!
//! 这里统一用 `lock_safe()`：中毒时把锁「洗干净」继续用，
//! 数据可能有一半是旧的，但应用不会崩 —— 对这个应用来说明显更好。

use std::sync::{Mutex, MutexGuard};

/// 拿锁；中毒了就当成正常锁继续用（忽略中毒标记）
pub fn lock_safe<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    match m.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}
