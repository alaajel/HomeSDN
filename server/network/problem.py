# SPDX-License-Identifier: AGPL-3.0-only

"""An error for a person, that the web UI can show in their language.

    raise Problem("wifi_password_length", f"wifi {name}: the password needs 8 to 63 characters",
                  name=name)

It's a ValueError (a bad request: 400 on the web), with
    code     what went wrong, a stable name: the page looks it up in its
             language file ("errors" in web-ui/static/i18n/<lang>.json) and
             fills in the values; codes are never reused for another meaning
    params   the values in the message ({name} in a translation)
    message  the English text (str(problem)): for the logs, the command line,
             and a language without that code
"""


def _plain(params):
    """The values as JSON can carry them (anything else as its text)."""
    return {k: v if isinstance(v, (str, int, float, bool)) or v is None else str(v) for k, v in params.items()}


def coded(code, **params):
    """A status or a reason inside an answer, for the page to say in the
    user's language: {"code", "params"}, next to the English text (no code:
    None, the page shows the text)."""
    return {"code": code or None, "params": _plain(params)}


class Problem(ValueError):
    def __init__(self, code, message, **params):
        super().__init__(message)
        self.code = code
        self.params = _plain(params)
        self.items = []          # several problems at once (several())

    @classmethod
    def several(cls, problems, heading=""):
        """One error for a list of problems (each a Problem, or a plain message):
        the page shows each in the user's language; the message lists them all."""
        problems = [p if isinstance(p, Problem) else Problem("", str(p)) for p in problems]
        lines = [str(p) for p in problems]
        message = (heading + "\n- " + "\n- ".join(lines)) if heading else "; ".join(lines)
        out = cls("several", message, count=len(problems))
        out.items = problems
        return out


class Busy(RuntimeError):
    """Something is running that this has to wait for (a job): a RuntimeError
    with a code, like Problem's."""

    def __init__(self, code, message, **params):
        super().__init__(message)
        self.code = code
        self.params = _plain(params)
