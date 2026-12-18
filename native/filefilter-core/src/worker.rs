use napi::{
    Env, Result, Status,
    bindgen_prelude::{Object, Promise, ToNapiValue},
    threadsafe_function::ThreadsafeFunction,
};

use crate::fingerprint::system_error;

pub(crate) type Host<Effect, Reply> =
    ThreadsafeFunction<Effect, Promise<Reply>, Effect, Status, false>;

pub(crate) fn run<'env, T>(
    env: &'env Env,
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<Object<'env>>
where
    T: ToNapiValue + Send + 'static,
{
    let (deferred, promise) = env.create_deferred()?;
    // Host callbacks can use libuv for platform services such as Trash.
    // A dedicated worker never waits for them in the libuv thread pool.
    std::thread::Builder::new()
        .name("filefilter-worker".into())
        .spawn(move || match task() {
            Ok(value) => deferred.resolve(move |_| Ok(value)),
            Err(error) => deferred.reject(error),
        })
        .map_err(system_error)?;
    Ok(promise)
}
