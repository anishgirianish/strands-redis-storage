# Contributing Guidelines

Thank you for your interest in contributing to this project. Whether it's a bug report, new feature, correction, or additional
documentation, we greatly value feedback and contributions from the community.

Please read through this document before submitting any issues or pull requests to ensure we have all the necessary
information to effectively respond to your bug report or contribution.


## Reporting Bugs/Feature Requests

We welcome you to use the GitHub issue tracker to report bugs or suggest features.

When filing an issue, please check existing open, or recently closed, issues to make sure somebody else hasn't already
reported the issue. Please try to include as much information as you can. Details like these are incredibly useful:

* A reproducible test case or series of steps
* The version of this package, of `@strands-agents/sdk`, and of your Redis client library
* Which server you run against (Redis or Valkey, its version, standalone or cluster, self-hosted or managed)
* Anything unusual about your environment or deployment


## Development setup

The TypeScript package lives in `typescript/`. You need Node.js 22 or later, and Docker for the integration tests.

```bash
cd typescript
npm ci
npm run check        # format + lint + type-check + unit tests
npm run build
npm run test:integ   # starts Valkey, a Valkey cluster and an Upstash-compatible proxy with Docker Compose
```

A few conventions keep the code base consistent:

* **Unit tests sit next to the source** (`src/*.test.ts`) and run offline against the fakes in `test/fakes.ts`.
  Integration tests live in `test/integ/` and run against real servers.
* **Behaviour every client must share goes in `test/conformance.ts`.** That suite runs against every client, as a unit
  test against the fakes and as an integration test against the real libraries.
* **Every source file starts with the licence header**, and every exported function, class, method and option carries a
  doc comment with `@param`, `@returns` and `@throws` where they apply.
* **No runtime dependencies.** Client libraries are recognized by shape and are optional peer dependencies.
* **Commits follow [Conventional Commits](https://www.conventionalcommits.org/)** (`feat:`, `fix:`, `docs:` ...). The
  release notes and the next version number are generated from them.


## Contributing via Pull Requests
Contributions via pull requests are much appreciated. Before sending us a pull request, please ensure that:

1. You are working against the latest source on the *main* branch.
2. You check existing open, and recently merged, pull requests to make sure someone else hasn't addressed the problem already.
3. You open an issue to discuss any significant work - we would hate for your time to be wasted.

To send us a pull request, please:

1. Fork the repository.
2. Modify the source; please focus on the specific change you are contributing. If you also reformat all the code, it will be hard for us to focus on your change.
3. Ensure local tests pass (`npm run check`, and `npm run test:integ` if you touched anything that talks to Redis).
4. Commit to your fork using clear commit messages.
5. Send us a pull request, answering any default questions in the pull request interface.
6. Pay attention to any automated CI failures reported in the pull request, and stay involved in the conversation.

GitHub provides additional document on [forking a repository](https://help.github.com/articles/fork-a-repo/) and
[creating a pull request](https://help.github.com/articles/creating-a-pull-request/).


## Finding contributions to work on
Looking at the existing issues is a great way to find something to contribute on. Issues labelled 'help wanted' are a great place to start.


## Code of Conduct
This project has adopted the [Contributor Covenant](CODE_OF_CONDUCT.md). By participating, you are expected to uphold it.


## Security issue notifications
If you discover a potential security issue in this project, please report it privately as described in [SECURITY.md](SECURITY.md). Please do **not** create a public GitHub issue.


## Licensing

See the [LICENSE](LICENSE) file for this project's licensing. Contributions are accepted under the same licence.
