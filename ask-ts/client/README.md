# Remote ask client

Build with scriptc 0.6.0 and Clang using `./build.sh`. Pass an output path
as the first argument or set `SCRIPTC` to select the compiler. The build
checks coverage with Node islands disabled before linking the executable.

Set `ASK_REMOTE` to the server's base HTTP or HTTPS URL and
`ASK_REMOTE_TOKEN_FILE` to a readable bearer token file. Pass the same
arguments as to `ask`. The client forwards every argument, including
`--compact`, to the server and returns its output and exit status.

Run the contract tests with `python3 test_client.py ./ask-client`.
