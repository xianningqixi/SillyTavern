import bodyParser from 'body-parser';

const anonymousJson = bodyParser.json({ limit: '64kb' });
const anonymousForm = bodyParser.urlencoded({ extended: true, limit: '64kb', parameterLimit: 100 });
const authenticatedJson = bodyParser.json({ limit: '500mb' });
const authenticatedForm = bodyParser.urlencoded({ extended: true, limit: '500mb' });

/**
 * Bound anonymous login/registration payloads while retaining authenticated upload limits.
 * Must run after session authentication and CSRF validation.
 * @param {import('express').Request} request Request
 * @param {import('express').Response} response Response
 * @param {import('express').NextFunction} next Next middleware
 */
export default function requestBodyMiddleware(request, response, next) {
    const parseJson = request.user ? authenticatedJson : anonymousJson;
    const parseForm = request.user ? authenticatedForm : anonymousForm;
    parseJson(request, response, (error) => {
        if (error) return next(error);
        parseForm(request, response, next);
    });
}
